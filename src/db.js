import pg from 'pg';

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/flashsale',
  max: Number(process.env.DB_POOL_MAX || 30),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000
});
