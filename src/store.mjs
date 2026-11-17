import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openPostgres } from './postgres.mjs';
import { qaSchema, openQaStore } from './qa-store.mjs';

const now = () => Math.floor(Date.now() / 1000);

function schema(db, qaEnabled) {
  const session = db.table('session');
  const account = db.table('shopper_account');
  const login = db.table('login');
  return `
    CREATE TABLE IF NOT EXISTS ${session} (
      id TEXT PRIMARY KEY, subject TEXT NOT NULL, access_token TEXT NOT NULL, refresh_token TEXT,
      access_exp ${db.epoch} NOT NULL, expires ${db.epoch} NOT NULL, id_token TEXT
    ) ${db.strict};
    CREATE TABLE IF NOT EXISTS ${account} (
      issuer TEXT NOT NULL, subject TEXT NOT NULL, name TEXT NOT NULL, email TEXT,
      tier TEXT NOT NULL CHECK (tier IN ('Standard', 'Silver', 'Gold')),
      PRIMARY KEY (issuer, subject)
    ) ${db.strict};
    CREATE TABLE IF NOT EXISTS ${login} (
      id TEXT PRIMARY KEY, state TEXT NOT NULL, nonce TEXT NOT NULL,
      verifier TEXT NOT NULL, expires ${db.epoch} NOT NULL, return_to TEXT NOT NULL DEFAULT '/'
    ) ${db.strict};
    ${qaEnabled ? qaSchema(db) : ''}
  `;
}

export function openStore(path, issuer, qaEnabled = false) {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, 'a', 0o600));
  }
  const sqlite = new DatabaseSync(path);
  const statements = new Map();
  function prepare(sql) {
    if (!statements.has(sql)) statements.set(sql, sqlite.prepare(sql));
    return statements.get(sql);
  }
  const db = {
    table: name => name,
    epoch: 'INTEGER',
    identity: 'INTEGER PRIMARY KEY',
    strict: 'STRICT',
    get: (sql, ...args) => prepare(sql).get(...args),
    all: (sql, ...args) => prepare(sql).all(...args),
    run: (sql, ...args) => prepare(sql).run(...args),
    batch(updates) {
      sqlite.exec('BEGIN');
      try {
        for (const [sql, ...args] of updates) db.run(sql, ...args);
        sqlite.exec('COMMIT');
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
    close: () => sqlite.close(),
  };
  try {
    sqlite.exec(schema(db, qaEnabled));
    if (!db.all('PRAGMA table_info(session)').some(column => column.name === 'id_token')) {
      sqlite.exec('ALTER TABLE session ADD COLUMN id_token TEXT');
    }
    if (!db.all('PRAGMA table_info(login)').some(column => column.name === 'return_to')) {
      sqlite.exec("ALTER TABLE login ADD COLUMN return_to TEXT NOT NULL DEFAULT '/'");
    }
    return setupStore(db, issuer, qaEnabled);
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function openPostgresStore(connectionString, issuer, qaEnabled, caCertificate) {
  const db = await openPostgres(connectionString, caCertificate, db => schema(db, qaEnabled));
  return setupStore(db, issuer, qaEnabled);
}

function setupStore(db, issuer, qaEnabled) {
  const session = db.table('session');
  const account = db.table('shopper_account');
  const login = db.table('login');
  const qa = qaEnabled ? openQaStore(db, issuer) : null;
  const cleanup = () => {
    const time = now();
    return db.batch([
      [`DELETE FROM ${login} WHERE expires <= ?`, time],
      [`DELETE FROM ${session} WHERE expires <= ?`, time],
      ...(qa?.purgeStatements(time) ?? []),
    ]);
  };
  const timer = setInterval(async () => {
    try { await cleanup(); }
    catch { console.error('Could not remove expired storefront data.'); }
  }, 5 * 60 * 1000).unref();

  const getAccount = (subject) => db.get(`SELECT subject, name, email, tier FROM ${account} WHERE issuer = ? AND subject = ?`, issuer, subject);

  return {
    qa,
    async start(id, entry) {
      await cleanup();
      return db.run(`INSERT INTO ${login} (id, state, nonce, verifier, expires, return_to) VALUES (?, ?, ?, ?, ?, ?)`,
        id, entry.state, entry.nonce, entry.verifier, now() + 600, entry.returnTo);
    },
    async take(id) {
      if (!id) return null;
      const row = await db.get(`DELETE FROM ${login} WHERE id = ? RETURNING *`, id);
      return row?.expires > now() ? row : null;
    },
    save(id, tokens) {
      return db.run(`INSERT INTO ${session} (id, subject, access_token, refresh_token, access_exp, expires, id_token)
        VALUES (?, ?, ?, ?, ?, ?, ?)`, id, tokens.access.sub, tokens.access_token, tokens.refresh_token ?? null,
        tokens.access.exp, now() + 8 * 3600, tokens.id_token ?? null);
    },
    get(id) {
      return id ? db.get(`SELECT * FROM ${session} WHERE id = ? AND expires > ?`, id, now()) : null;
    },
    update(id, previous, tokens) {
      return db.run(`UPDATE ${session} SET access_token = ?, refresh_token = ?, access_exp = ?
        WHERE id = ? AND expires > ? AND access_token = ?`, tokens.access_token,
        tokens.refresh_token ?? previous.refresh_token, tokens.access.exp, id, now(), previous.access_token);
    },
    drop(id) { if (id) return db.run(`DELETE FROM ${session} WHERE id = ?`, id); },
    async recordAccount(subject, name, email, defaultTier) {
      const row = await db.get(`INSERT INTO ${account} AS existing (issuer, subject, name, email, tier)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT (issuer, subject) DO UPDATE SET
          name = COALESCE(NULLIF(excluded.name, ''), existing.name),
          email = COALESCE(excluded.email, existing.email)
        WHERE (excluded.name <> '' AND excluded.name <> existing.name)
          OR (excluded.email IS NOT NULL AND excluded.email IS DISTINCT FROM existing.email)
        RETURNING subject, name, email, tier`, issuer, subject, name, email, defaultTier);
      return row ?? getAccount(subject);
    },
    accounts(query, offset) {
      const pattern = '%' + query.replace(/[!%_]/g, value => '!' + value) + '%';
      return db.all(`SELECT subject, name, email, tier FROM ${account}
        WHERE issuer = ? AND (LOWER(name) LIKE ? ESCAPE '!' OR LOWER(COALESCE(email, '')) LIKE ? ESCAPE '!'
          OR LOWER(subject) LIKE ? ESCAPE '!')
        ORDER BY LOWER(name), subject LIMIT 51 OFFSET ?`, issuer, pattern, pattern, pattern, offset);
    },
    changeTier(subject, tier) {
      return db.get(`UPDATE ${account} SET tier = ? WHERE issuer = ? AND subject = ? RETURNING subject, name, email, tier`, tier, issuer, subject);
    },
    close() { clearInterval(timer); return db.close(); },
  };
}
