import assert from 'node:assert/strict';
import { pool } from '../src/db.js';
import { redis, connectRedis } from '../src/redis.js';
await connectRedis();
const URL = process.env.TEST_URL || 'http://localhost:3000';
const run = Date.now();
const post = (path, headers = {}, body) => fetch(URL + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body || {}) });
const register = async n => {
  const r = await post('/register', {}, { email: `edge-${n}-${run}@test.com`, password: 'pass12345' });
  assert.equal(r.status, 201);
  const { token, user } = await r.json();
  await redis.set(`queue:active:${user.id}`, '1', { EX: 120 });
  return { Authorization: `Bearer ${token}` };
};
try {
  const event = (await pool.query('INSERT INTO events(name) VALUES($1) RETURNING id', [`edge-${run}`])).rows[0].id;
  const seats = (await pool.query("INSERT INTO seats(event_id,label) VALUES($1,'A'),($1,'B'),($1,'C') RETURNING id", [event])).rows;
  const [u1, u2] = await Promise.all([register(1), register(2)]);

  // A key cannot be reused for a different seat.
  const a = seats[0].id, b = seats[1].id;
  assert.equal((await post(`/seats/${a}/hold`, u1)).status, 200);
  const first = await post(`/seats/${a}/pay`, { ...u1, 'Idempotency-Key': `same-${run}` });
  assert.equal(first.status, 200);
  const reused = await post(`/seats/${b}/pay`, { ...u1, 'Idempotency-Key': `same-${run}` });
  assert.equal(reused.status, 409);

  // A different key cannot buy a seat already booked by someone else.
  const bookedByOther = await post(`/seats/${a}/pay`, { ...u2, 'Idempotency-Key': `other-${run}` });
  assert.equal(bookedByOther.status, 409);

  // A failed mock payment is recorded once and replayed as the same failed result.
  const c = seats[2].id;
  assert.equal((await post(`/seats/${c}/hold`, u2)).status, 200);
  const failedKey = `fail-${run}`;
  const failed = await post(`/seats/${c}/pay`, { ...u2, 'Idempotency-Key': failedKey }, { simulateFailure: true });
  assert.equal(failed.status, 402);
  const replay = await post(`/seats/${c}/pay`, { ...u2, 'Idempotency-Key': failedKey });
  assert.equal(replay.status, 402);

  // Force the hold to expire, then verify the late mock capture is refunded, not booked.
  await pool.query("UPDATE seats SET hold_until=now()-interval '1 second' WHERE id=$1", [c]);
  const late = await post(`/seats/${c}/pay`, { ...u2, 'Idempotency-Key': `late-${run}` });
  assert.equal(late.status, 409);
  const lateBody = await late.json(); assert.equal(lateBody.payment.status, 'REFUNDED');
  const state = await pool.query('SELECT status FROM seats WHERE id=$1', [c]);
  assert.notEqual(state.rows[0].status, 'BOOKED'); // payment never books an expired hold
  console.log('PASS: key reuse, already-booked seat, failed payment replay and late-payment refund.');
} finally { await pool.end(); await redis.quit(); }
