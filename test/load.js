// 500 users compete for 50 seats. Start the app first; Works with default settings.
import assert from 'node:assert/strict';
import { pool } from '../src/db.js';
import { redis, connectRedis } from '../src/redis.js';
await connectRedis();
import jwt from 'jsonwebtoken';
const URL = process.env.TEST_URL || 'http://localhost:3000';
const run = Date.now();
const post = (path, headers = {}, body) => fetch(URL + path, {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body)
});
try {
  const event = (await pool.query('INSERT INTO events(name) VALUES($1) RETURNING id', [`load-${run}`])).rows[0].id;
  const seats = (await pool.query(`INSERT INTO seats(event_id,label) SELECT $1,'L'||n FROM generate_series(1,50)n RETURNING id`, [event])).rows;
  // Seed test accounts directly so the auth endpoint's anti-abuse limit is not the bottleneck.
  const emails = Array.from({ length: 500 }, (_, i) => `load-${i}-${run}@test.com`);
  const created = await pool.query(
    'INSERT INTO users(email,password_hash) SELECT unnest($1::text[]), $2 RETURNING id',
    [emails, 'load-test-not-used-for-login']);
  const secret = process.env.JWT_SECRET || 'local-development-secret-change-me';
  const users = created.rows.map(row => ({ Authorization: `Bearer ${jwt.sign({ id: row.id }, secret, { expiresIn: '2h' })}` }));
  // Admit test users directly so the waiting room does not slow the concurrency test.
  await Promise.all(created.rows.map(r => redis.set(`queue:active:${r.id}`, '1', { EX: 120 })));
  const start = performance.now();
  const holds = await Promise.all(users.map(async (user, i) => {
    const seat = seats[i % 50].id;
    const r = await post(`/seats/${seat}/hold`, user);
    return { user, seat, status: r.status };
  }));
  console.log(`500 hold requests took ${Math.round(performance.now() - start)} ms`);
  const winners = holds.filter(x => x.status === 200);
  assert.equal(winners.length, 50);
  assert.equal(holds.filter(x => x.status === 409).length, 450);
  await Promise.all(winners.map(async ({ user, seat }) => {
    const key = `load-${run}-${seat}`;
    const pay = () => post(`/seats/${seat}/pay`, { ...user, 'Idempotency-Key': key });
    const [a, b] = await Promise.all([pay(), pay()]);
    assert.equal(a.status, 200); assert.equal(b.status, 200);
    const [pa, pb] = await Promise.all([a.json(), b.json()]);
    assert.equal(pa.booking.id, pb.booking.id);
    assert.equal(pa.payment.id, pb.payment.id);
  }));
  const count = await pool.query('SELECT count(*)::int AS n FROM bookings b JOIN seats s ON s.id=b.seat_id WHERE s.event_id=$1', [event]);
  assert.equal(count.rows[0].n, 50);
  console.log('PASS: 500 users, 50 seats, 50 bookings, 0 double bookings; concurrent retries are idempotent.');
} finally { await pool.end(); await redis.quit(); }
