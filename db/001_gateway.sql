CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  environment TEXT NOT NULL,
  cashier TEXT NOT NULL,
  ciphertext TEXT,
  active INTEGER NOT NULL CHECK (active IN (0, 1))
);
CREATE UNIQUE INDEX active_session ON sessions(environment, cashier) WHERE active = 1;

CREATE TABLE attempts (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  cashier TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (currency = 'KZT'),
  amount INTEGER NOT NULL CHECK (amount > 0),
  state TEXT NOT NULL CHECK (state IN ('creating', 'pending', 'review', 'closed', 'paid')),
  operation_id TEXT,
  qr_url TEXT,
  checkout_url TEXT,
  expires_at INTEGER,
  session_id TEXT REFERENCES sessions(id),
  revision INTEGER NOT NULL DEFAULT 1,
  reason TEXT,
  evidence_ref TEXT,
  created_at INTEGER NOT NULL,
  next_check INTEGER NOT NULL
);
CREATE UNIQUE INDEX active_attempt ON attempts(environment, order_id) WHERE state IN ('creating', 'pending', 'review');
CREATE UNIQUE INDEX operation_identity ON attempts(environment, operation_id) WHERE operation_id IS NOT NULL;
CREATE INDEX attempts_by_order ON attempts(environment, order_id);
CREATE INDEX attempts_due ON attempts(next_check) WHERE state <> 'paid';

CREATE TABLE webhook_outbox (
  id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL UNIQUE REFERENCES attempts(id),
  key_id TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_try INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'delivered', 'failed')),
  http_status INTEGER
);

CREATE TABLE login_limits (
  environment TEXT NOT NULL,
  cashier TEXT NOT NULL,
  window_since INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (environment, cashier)
);

CREATE TABLE mock_operations (
  id INTEGER PRIMARY KEY,
  attempt_id TEXT NOT NULL UNIQUE,
  amount INTEGER NOT NULL,
  status TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
