import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from './db.js';
import { redis, connectRedis } from './redis.js';

const app = express();
const PORT = Number(process.env.PORT || 3000);
const SECRET = process.env.JWT_SECRET;
const HOLD_SECONDS = Number(process.env.HOLD_SECONDS || 300);
const QUEUE_REQUIRED = process.env.QUEUE_REQUIRED !== 'false';
const QUEUE_CAPACITY = Number(process.env.QUEUE_CAPACITY || 20);
const QUEUE_ACTIVE_SECONDS = Number(process.env.QUEUE_ACTIVE_SECONDS || 360);
const MAX_SEATS = Number(process.env.MAX_SEATS_PER_USER || 2);
const AMOUNT_PAISE = Number(process.env.MOCK_PAYMENT_AMOUNT_PAISE || 9900);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

if (!SECRET || SECRET.length < 24) {
  if (process.env.NODE_ENV === 'production') throw new Error('Set JWT_SECRET to a random value of at least 24 characters');
  console.warn('WARNING: using an insecure development JWT secret. Set JWT_SECRET before deployment.');
}
const jwtSecret = SECRET || 'local-development-secret-change-me';
app.use(express.json({ limit: '32kb' }));
app.use(express.static(path.join(__dirname, '../public')));
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function auth(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    if (!header.startsWith('Bearer ')) throw new Error('Missing bearer token');
    req.userId = jwt.verify(header.slice(7), jwtSecret).id;
    next();
  } catch {
    res.status(401).json({ error: 'Login required' });
  }
}

// Redis fixed-window rate limiter. Separate buckets keep login limits stricter.
const rateLimit = ({ limit = 120, windowSeconds = 60, prefix = 'api' } = {}) => wrap(async (req, res, next) => {
  let who = req.ip;
  try { who = 'user:' + jwt.verify((req.headers.authorization || '').slice(7), jwtSecret).id; } catch {}
  const identity = `${prefix}:${who}`;
  const key = `rate:${identity}:${Math.floor(Date.now() / (windowSeconds * 1000))}`;
  const count = await redis.incr(key);
  if (count === 1) await redis.expire(key, windowSeconds + 2);
  res.setHeader('RateLimit-Limit', String(limit));
  res.setHeader('RateLimit-Remaining', String(Math.max(0, limit - count)));
  if (count > limit) return res.status(429).json({ error: 'Too many requests. Please try again shortly.' });
  next();
});
app.use(rateLimit({ limit: Number(process.env.RATE_LIMIT_MAX || 180), windowSeconds: 60, prefix: 'general' }));
app.use(['/register', '/login'], (req, res, next) => { delete req.headers.authorization; next(); }, rateLimit({ limit: 10, windowSeconds: 60, prefix: 'auth' }));

const requireAdmission = wrap(async (req, res, next) => {
  if (!QUEUE_REQUIRED) return next();
  if (!(await redis.exists(`queue:active:${req.userId}`)))
    return res.status(429).json({ error: 'Join the waiting room first', code: 'QUEUE_REQUIRED' });
  next();
});

app.get('/health', wrap(async (req, res) => {
  await pool.query('SELECT 1');
  await redis.ping();
  res.json({ status: 'ok', database: 'ok', redis: 'ok' });
}));

app.post('/register', wrap(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  if (!/^\S+@\S+\.\S+$/.test(email) || password.length < 8 || password.length > 72)
    return res.status(400).json({ error: 'Enter a valid email and a password of 8–72 characters' });
  const hash = await bcrypt.hash(password, 12);
  const { rows } = await pool.query(
    'INSERT INTO users (email, password_hash) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING id,email', [email, hash]);
  if (!rows[0]) return res.status(409).json({ error: 'Email already registered' });
  res.status(201).json({ token: jwt.sign({ id: rows[0].id }, jwtSecret, { expiresIn: '2h' }), user: rows[0] });
}));

app.post('/login', wrap(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const { rows } = await pool.query('SELECT id,email,password_hash FROM users WHERE email=$1', [email]);
  if (!rows[0] || !(await bcrypt.compare(password, rows[0].password_hash)))
    return res.status(401).json({ error: 'Wrong email or password' });
  res.json({ token: jwt.sign({ id: rows[0].id }, jwtSecret, { expiresIn: '2h' }), user: { id: rows[0].id, email: rows[0].email } });
}));

app.get('/events', wrap(async (req, res) => {
  res.json((await pool.query('SELECT id,name,starts_at FROM events ORDER BY id')).rows);
}));

app.get('/events/:id/seats', wrap(async (req, res) => {
  const eventId = Number(req.params.id);
  if (!Number.isInteger(eventId) || eventId < 1) return res.status(400).json({ error: 'Invalid event id' });
  const { rows } = await pool.query(
    `SELECT id,label,CASE WHEN status='HELD' AND hold_until <= now() THEN 'AVAILABLE' ELSE status END AS status
     FROM seats WHERE event_id=$1 ORDER BY id`, [eventId]);
  res.json(rows);
}));

// The logged-in user's active holds, so the page can restore them after a reload or login.
app.get('/events/:id/my-holds', auth, wrap(async (req, res) => {
  const eventId = Number(req.params.id);
  if (!Number.isInteger(eventId) || eventId < 1) return res.status(400).json({ error: 'Invalid event id' });
  const { rows } = await pool.query(
    `SELECT id,label,hold_until FROM seats
     WHERE event_id=$1 AND held_by=$2 AND status='HELD' AND hold_until > now()
     ORDER BY hold_until`, [eventId, req.userId]);
  res.json(rows);
}));

// Waiting room: Redis sorted sets preserve FIFO order; admission passes expire automatically.
app.post('/queue/join', auth, wrap(async (req, res) => {
  const id = String(req.userId);
  if (!(await redis.exists(`queue:active:${id}`)))
    await redis.zAdd('queue:waiting', [{ score: Date.now(), value: id }], { NX: true });
  res.status(202).json({ message: 'You are in the waiting room' });
}));

app.get('/queue/status', auth, wrap(async (req, res) => {
  const id = String(req.userId);
  const activeTtl = await redis.ttl(`queue:active:${id}`);
  if (activeTtl > 0) return res.json({ status: 'ADMITTED', expiresIn: activeTtl });
  const position = await redis.zRank('queue:waiting', id);
  if (position === null) return res.status(404).json({ error: 'Not in the queue. Join again.' });
  res.json({ status: 'WAITING', position: position + 1 });
}));

app.post('/seats/:id/hold', auth, requireAdmission, wrap(async (req, res) => {
  const seatId = Number(req.params.id);
  if (!Number.isInteger(seatId) || seatId < 1) return res.status(400).json({ error: 'Invalid seat id' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [req.userId]);
    const mine = await client.query(
      `SELECT count(*)::int AS n FROM seats s
       WHERE s.event_id = (SELECT event_id FROM seats WHERE id=$2)
         AND ((s.status='HELD' AND s.held_by=$1 AND s.hold_until > now())
           OR (s.status='BOOKED' AND EXISTS (SELECT 1 FROM bookings b WHERE b.seat_id=s.id AND b.user_id=$1)))`,
      [req.userId, seatId]);
    if (mine.rows[0].n >= MAX_SEATS) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: `Limit is ${MAX_SEATS} seats per person` });
    }
    const { rows } = await client.query(
      `UPDATE seats SET status='HELD',held_by=$1,hold_until=now()+make_interval(secs=>$2)
       WHERE id=$3 AND (status='AVAILABLE' OR (status='HELD' AND hold_until <= now()))
       RETURNING id,hold_until`, [req.userId, HOLD_SECONDS, seatId]);
    await client.query('COMMIT');
    if (!rows[0]) return res.status(409).json({ error: 'Seat not available' });
    res.json({ ...rows[0], holdSeconds: HOLD_SECONDS });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

// Mock payment: set {simulateFailure:true} to test a declined payment.
// A late captured payment is recorded as REFUNDED rather than booking an expired seat.
app.post('/seats/:id/pay', auth, requireAdmission, wrap(async (req, res) => {
  const seatId = Number(req.params.id);
  const key = String(req.headers['idempotency-key'] || '').trim();
  if (!Number.isInteger(seatId) || seatId < 1) return res.status(400).json({ error: 'Invalid seat id' });
  if (!key || key.length > 128) return res.status(400).json({ error: 'Idempotency-Key header (1–128 chars) required' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Serialize retries that use the same user/key, including simultaneous first attempts.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [String(req.userId), key]);
    const previous = (await client.query('SELECT * FROM payments WHERE user_id=$1 AND idempotency_key=$2 FOR UPDATE', [req.userId, key])).rows[0];
    if (previous) {
  if (Number(previous.seat_id) !== seatId) {
    await client.query('ROLLBACK');
    return res.status(409).json({
      error: 'This idempotency key was already used for another seat'
    });
  }

  let booking = null;

  if (previous.booking_id) {
    booking = (await client.query(
      'SELECT * FROM bookings WHERE id=$1',
      [previous.booking_id]
    )).rows[0] || null;
  }

  await client.query('COMMIT');

  const statusCode =
    previous.status === 'SUCCEEDED' ? 200 :
    previous.status === 'REFUNDED' ? 409 : 402;

  return res.status(statusCode).json({
    booking,
    payment: previous,
    replayed: true,
    message: previous.status === 'REFUNDED'
      ? 'Late payment was refunded'
      : undefined
  });
}

    const seat = (await client.query('SELECT * FROM seats WHERE id=$1 FOR UPDATE', [seatId])).rows[0];
    if (!seat) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Seat not found' });
    }
    const isValidHold = seat.status === 'HELD' && Number(seat.held_by) === Number(req.userId) && new Date(seat.hold_until).getTime() > Date.now();

    if (req.body.simulateFailure === true) {
      const payment = (await client.query(
        `INSERT INTO payments(user_id,seat_id,idempotency_key,status,amount_paise)
         VALUES($1,$2,$3,'FAILED',$4) RETURNING *`, [req.userId, seatId, key, AMOUNT_PAISE])).rows[0];
      await client.query('COMMIT');
      return res.status(402).json({ payment, error: 'Mock payment declined. Use a new key for a new attempt.' });
    }

    if (!isValidHold) {
      // The mock gateway represents a captured payment; immediately create a refund record.
      const payment = (await client.query(
        `INSERT INTO payments(user_id,seat_id,idempotency_key,status,amount_paise)
         VALUES($1,$2,$3,'REFUNDED',$4) RETURNING *`, [req.userId, seatId, key, AMOUNT_PAISE])).rows[0];
      await client.query('COMMIT');
      return res.status(409).json({ payment, error: 'Hold expired or does not belong to you. Mock payment refunded.' });
    }

    await client.query("UPDATE seats SET status='BOOKED',held_by=NULL,hold_until=NULL WHERE id=$1", [seatId]);
    const booking = (await client.query(
      'INSERT INTO bookings(user_id,seat_id,idempotency_key) VALUES($1,$2,$3) RETURNING *', [req.userId, seatId, key])).rows[0];
    const payment = (await client.query(
      `INSERT INTO payments(user_id,seat_id,idempotency_key,status,amount_paise,booking_id)
       VALUES($1,$2,$3,'SUCCEEDED',$4,$5) RETURNING *`, [req.userId, seatId, key, AMOUNT_PAISE, booking.id])).rows[0];
    await client.query('COMMIT');
    res.json({ booking, payment, message: 'Booking confirmed' });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') return res.status(409).json({ error: 'Seat or idempotency key already used' });
    throw err;
  } finally {
    client.release();
  }
}));

// Release expired holds in batches; the DB timestamp is the source of truth.
const expiryTimer = setInterval(() => {
  pool.query(`UPDATE seats SET status='AVAILABLE',held_by=NULL,hold_until=NULL
              WHERE status='HELD' AND hold_until <= now()`).catch(err => console.error('Expiry job:', err.message));
}, 5000);

// Single-worker lock prevents multiple app replicas from admitting beyond the configured capacity.
async function processQueue() {
  const lock = await redis.set('queue:worker-lock', '1', { NX: true, PX: 2500 });
  if (!lock) return;
  try {
    const now = Date.now();
    await redis.zRemRangeByScore('queue:active', '-inf', now);
    const activeCount = await redis.zCard('queue:active');
    const slots = Math.max(0, QUEUE_CAPACITY - activeCount);
    if (!slots) return;
    const waiting = await redis.zRange('queue:waiting', 0, slots - 1);
    for (const ticket of waiting) {
      const removed = await redis.zRem('queue:waiting', ticket);
      if (!removed) continue;
      const expiresAt = Date.now() + QUEUE_ACTIVE_SECONDS * 1000;
      await redis.zAdd('queue:active', [{ score: expiresAt, value: ticket }]);
      await redis.set(`queue:active:${ticket}`, '1', { EX: QUEUE_ACTIVE_SECONDS });
    }
  } finally {
    await redis.del('queue:worker-lock');
  }
}
const queueTimer = setInterval(() => processQueue().catch(err => console.error('Queue worker:', err.message)), 1000);

app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  if (err.status >= 400 && err.status < 500) return res.status(err.status).json({ error: 'Bad request' });
  res.status(500).json({ error: 'Server error' });
});

await connectRedis();
const server = app.listen(PORT, () => console.log(`Flash Sale Booking running on port ${PORT}`));
async function shutdown() {
  clearInterval(expiryTimer);
  clearInterval(queueTimer);
  server.close();
  await pool.end();
  if (redis.isOpen) await redis.quit();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
