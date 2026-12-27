# Flash Sale Seat Booking

A full-stack seat-booking demo built with Node.js, Express, PostgreSQL, Redis and vanilla JavaScript. It demonstrates atomic seat holds, expiring reservations, idempotent mock payments, late-payment refunds, Redis rate limiting, a FIFO waiting room and a 500-user concurrency test.

## Run locally with Docker

Requirements: Docker Desktop / Docker Engine with Compose.

```bash
# Optional: create a .env file and set a long random JWT secret
cp .env.example .env
# Edit .env and replace JWT_SECRET with a unique random secret
# Start PostgreSQL, Redis and the app
docker compose up --build
```

Open `http://localhost:3000`. The health endpoint is `http://localhost:3000/health`.

The first database startup runs `schema.sql` and creates a demo event with 100 seats. If you change the schema and need a clean local database, run `docker compose down -v` and then `docker compose up --build` (this deletes the local database volume).

## Run without Docker for the app

You still need PostgreSQL and Redis running. Set these environment variables:

```bash
DATABASE_URL=postgres://postgres:postgres@localhost:5432/flashsale
# Initialize the schema once: psql "$DATABASE_URL" -f schema.sql
REDIS_URL=redis://localhost:6379
JWT_SECRET=a-long-random-secret-at-least-24-characters
```

Then:

```bash
npm install
npm start
```

## Main API

| Method | Path | Purpose |
|---|---|---|
| POST | `/register` | Create account; body `{ "email", "password" }` |
| POST | `/login` | Login; returns JWT |
| GET | `/events` | List events |
| GET | `/events/:id/seats` | List seats and their current state |
| POST | `/queue/join` | Join the waiting room; Bearer token required |
| GET | `/queue/status` | Check queue position/admission |
| POST | `/seats/:id/hold` | Hold an available seat for five minutes; Bearer token required |
| POST | `/seats/:id/pay` | Mock payment; Bearer token and `Idempotency-Key` required |
| GET | `/health` | Check PostgreSQL and Redis connectivity |

For payment, send `Idempotency-Key: <unique-key>`. Repeating the same request with the same user/key returns the original payment result. Reusing a key for another seat returns `409`. To simulate a declined payment, send `{ "simulateFailure": true }`; use a new key for a new attempt. A payment request after a hold expires records a `REFUNDED` mock payment and does not book the seat.

## Waiting room and rate limiting

Redis implements a fixed-window rate limiter and a FIFO waiting room. The worker admits up to `QUEUE_CAPACITY` visitors and gives each an expiring pass. The browser automatically joins and polls the waiting room.

- `QUEUE_REQUIRED=true` (default): hold and payment need an admission pass tied to the logged-in user.
- `QUEUE_REQUIRED=false`: turns the check off.
- Each user can hold or book at most `MAX_SEATS_PER_USER` seats (default 2) per event.
- Logged-in requests are rate limited per user, others per IP.

## Tests

Run tests from your host machine while the Compose services are running. The test process must connect to PostgreSQL through the published localhost port, and its JWT secret must match the app's secret:

```bash
npm install
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/flashsale
export JWT_SECRET='the-same-secret-from-your-dotenv-file'
export TEST_URL=http://localhost:3000
npm run test:load
npm run test:edge
```

`test:load` creates 500 test users directly in PostgreSQL (so login rate limits do not distort the concurrency test) and 50 seats, sends 500 simultaneous hold requests, and verifies exactly 50 holds succeed. It then sends two simultaneous payment retries for every winner and verifies they resolve to the same booking/payment. `test:edge` checks idempotency-key reuse, attempts to pay for another user's booked seat, failed payment replay and late-payment refund behavior.

The tests work with default settings and need `REDIS_URL` if Redis is not on localhost. They leave test data behind, so use a development database.

## Deployment notes

The included Dockerfile and Compose file are suitable for a small single-host demo. For a public deployment:

1. Use managed PostgreSQL and Redis, or deploy the Compose stack on a secured VM.
2. Set a unique, long `JWT_SECRET`; never use the development fallback.
3. Keep `QUEUE_REQUIRED=true` and tune queue capacity/rate limits to the database and server capacity.
4. Put the app behind HTTPS and a reverse proxy/load balancer. Configure trusted proxy handling before relying on client IP rate limits.
5. Configure database backups, monitoring, log retention and health checks.
6. Replace mock payment with a real payment provider's server-side order/signature/webhook flow. Never treat a browser redirect as proof of payment.

## Important limitations

This is an educational prototype, not a production ticketing/payment platform. Mock payments do not move real money. The Redis queue and rate limiter are intentionally small/simple; production deployments need operational monitoring, abuse protection, queue recovery policies and a carefully designed payment-webhook/refund workflow. The queue worker uses a Redis lock to avoid multiple app replicas admitting beyond the configured capacity.
