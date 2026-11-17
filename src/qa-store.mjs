import { createHash } from 'node:crypto';

export const fingerprint = value => createHash('sha256').update(value).digest('hex');

export function qaSchema(db) {
  return `
    CREATE TABLE IF NOT EXISTS ${db.table('qa_config')} (
      issuer TEXT NOT NULL, client TEXT NOT NULL, config TEXT NOT NULL,
      expire_before ${db.epoch} NOT NULL DEFAULT 0, PRIMARY KEY (issuer, client)
    ) ${db.strict};
    CREATE TABLE IF NOT EXISTS ${db.table('qa_logs')} (
      id ${db.identity}, issuer TEXT NOT NULL, client TEXT NOT NULL, entry TEXT NOT NULL
    ) ${db.strict};
    CREATE INDEX IF NOT EXISTS qa_logs_client ON ${db.table('qa_logs')} (issuer, client, id DESC);
    CREATE TABLE IF NOT EXISTS ${db.table('qa_opaque')} (
      issuer TEXT NOT NULL, digest TEXT NOT NULL, jwt TEXT NOT NULL, expires ${db.epoch} NOT NULL,
      PRIMARY KEY (issuer, digest)
    ) ${db.strict};
    CREATE TABLE IF NOT EXISTS ${db.table('qa_refresh')} (
      issuer TEXT NOT NULL, client TEXT NOT NULL, digest TEXT NOT NULL, expires ${db.epoch} NOT NULL,
      PRIMARY KEY (issuer, client, digest)
    ) ${db.strict};
  `;
}

export function openQaStore(db, issuer) {
  const config = db.table('qa_config');
  const logs = db.table('qa_logs');
  const opaque = db.table('qa_opaque');
  const refresh = db.table('qa_refresh');
  const now = () => Math.floor(Date.now() / 1000);
  return {
    async config(client) {
      const row = await db.get(`SELECT config, expire_before FROM ${config} WHERE issuer = ? AND client = ?`, issuer, client);
      return { ...(row ? JSON.parse(row.config) : {}), expireBefore: Number(row?.expire_before ?? 0) };
    },
    save(client, settings) {
      return db.run(`INSERT INTO ${config} (issuer, client, config) VALUES (?, ?, ?)
        ON CONFLICT (issuer, client) DO UPDATE SET config = excluded.config`, issuer, client, JSON.stringify(settings));
    },
    expire(client, ts) {
      return db.run(`INSERT INTO ${config} (issuer, client, config, expire_before) VALUES (?, ?, '{}', ?)
        ON CONFLICT (issuer, client) DO UPDATE SET expire_before = excluded.expire_before`, issuer, client, ts);
    },
    reset(client) {
      return db.batch([
        [`DELETE FROM ${config} WHERE issuer = ? AND client = ?`, issuer, client],
        [`DELETE FROM ${refresh} WHERE issuer = ? AND client = ?`, issuer, client],
      ]);
    },
    async log(client, entry) {
      await db.run(`INSERT INTO ${logs} (issuer, client, entry) VALUES (?, ?, ?)`, issuer, client, JSON.stringify(entry));
      await db.run(`DELETE FROM ${logs} WHERE issuer = ? AND client = ? AND id <= (
        SELECT id FROM ${logs} WHERE issuer = ? AND client = ? ORDER BY id DESC LIMIT 1 OFFSET 200)`, issuer, client, issuer, client);
    },
    async list(client) {
      const rows = await db.all(`SELECT entry FROM ${logs} WHERE issuer = ? AND client = ? ORDER BY id DESC LIMIT 200`, issuer, client);
      return rows.map(row => JSON.parse(row.entry));
    },
    clear: client => db.run(`DELETE FROM ${logs} WHERE issuer = ? AND client = ?`, issuer, client),
    putOpaque: (handle, jwt, exp) => db.run(`INSERT INTO ${opaque} (issuer, digest, jwt, expires) VALUES (?, ?, ?, ?)`,
      issuer, fingerprint(handle), jwt, exp),
    async resolveOpaque(handle) {
      const row = await db.get(`SELECT jwt FROM ${opaque} WHERE issuer = ? AND digest = ? AND expires > ?`, issuer, fingerprint(handle), now());
      return row?.jwt;
    },
    async spent(client, digest) {
      return !!(await db.get(`SELECT 1 FROM ${refresh} WHERE issuer = ? AND client = ? AND digest = ? AND expires > ?`, issuer, client, digest, now()));
    },
    consume(client, digest) {
      return db.run(`INSERT INTO ${refresh} (issuer, client, digest, expires) VALUES (?, ?, ?, ?)
        ON CONFLICT (issuer, client, digest) DO UPDATE SET expires = excluded.expires`, issuer, client, digest, now() + 30 * 86400);
    },
    purgeStatements: time => [
      [`DELETE FROM ${opaque} WHERE expires <= ?`, time],
      [`DELETE FROM ${refresh} WHERE expires <= ?`, time],
    ],
  };
}
