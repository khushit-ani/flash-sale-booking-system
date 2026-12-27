CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS events (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  starts_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS seats (
  id SERIAL PRIMARY KEY,
  event_id INT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'AVAILABLE' CHECK (status IN ('AVAILABLE','HELD','BOOKED')),
  held_by INT REFERENCES users(id),
  hold_until TIMESTAMPTZ,
  UNIQUE (event_id, label),
  CHECK ((status = 'HELD' AND held_by IS NOT NULL AND hold_until IS NOT NULL) OR status <> 'HELD')
);

CREATE TABLE IF NOT EXISTS bookings (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id),
  seat_id INT NOT NULL UNIQUE REFERENCES seats(id),
  idempotency_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS payments (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id),
  seat_id INT NOT NULL REFERENCES seats(id),
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('SUCCEEDED','FAILED','REFUNDED')),
  amount_paise INT NOT NULL DEFAULT 0,
  booking_id INT REFERENCES bookings(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key)
);

INSERT INTO events (name) SELECT 'College Fest Night'
WHERE NOT EXISTS (SELECT 1 FROM events WHERE name = 'College Fest Night');

INSERT INTO seats (event_id, label)
SELECT e.id, 'S' || n
FROM events e CROSS JOIN generate_series(1, 100) n
WHERE e.name = 'College Fest Night'
ON CONFLICT (event_id, label) DO NOTHING;
