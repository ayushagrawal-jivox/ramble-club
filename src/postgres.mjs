import pg from 'pg';

const schema = 'ramble_storefront';
const parameterize = (sql, args) => {
  let index = 0;
  return [sql.replace(/\?/g, () => '$' + ++index), args];
};

export async function openPostgres(connectionString, caCertificate, initialize) {
  if (caCertificate && new URL(connectionString).search) {
    throw new Error('Use the storefront database URL without query options when a CA certificate is configured.');
  }
  const pool = new pg.Pool({
    connectionString,
    ...(caCertificate ? { ssl: { ca: caCertificate, rejectUnauthorized: true } } : {}),
    max: 4,
    connectionTimeoutMillis: 5000,
    query_timeout: 5000,
  });
  pool.on('error', () => console.error('An idle storefront database connection closed unexpectedly.'));
  const query = (sql, args) => pool.query(...parameterize(sql, args));
  const db = {
    table: name => schema + '.' + name,
    epoch: 'BIGINT',
    identity: 'BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY',
    strict: '',
    get: async (sql, ...args) => (await query(sql, args)).rows[0],
    all: async (sql, ...args) => (await query(sql, args)).rows,
    run: (sql, ...args) => query(sql, args),
    async batch(statements) {
      const client = await pool.connect();
      let discard = false;
      try {
        await client.query('BEGIN');
        for (const [sql, ...args] of statements) await client.query(...parameterize(sql, args));
        await client.query('COMMIT');
      } catch (error) {
        try { await client.query('ROLLBACK'); } catch { discard = true; }
        throw error;
      } finally {
        client.release(discard);
      }
    },
    close: () => pool.end(),
  };
  try {
    await pool.query(initialize(db));
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
}
