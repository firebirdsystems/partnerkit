-- Test referrals: the admin's Test page, where the owner follows a made-up
-- partner's link and buys, and sees which steps worked. Nothing here is a
-- commission: a test never touches the ledger.

CREATE TABLE test_runs (
  -- The made-up partner code, like "test-7k2m9qxa4c". Never in codes. The row
  -- stays after the test ends, so the renewals of a subscription bought in it
  -- are known for what they are.
  code TEXT PRIMARY KEY,
  product TEXT NOT NULL,
  started_at TEXT NOT NULL,
  -- When it stops by itself.
  expires_at TEXT NOT NULL,
  -- When the owner ended it, or started another.
  closed_at TEXT
);

-- One test at a time for a product.
CREATE UNIQUE INDEX test_runs_open ON test_runs (product) WHERE closed_at IS NULL;

-- What was seen while a test was open: one row for each kind of thing
-- (`step`) and what it was about (`ref`: a Stripe id, an event type or '').
-- Seen again, it replaces the row. Whether the test worked is read from these,
-- and stored nowhere. No customer is named.
CREATE TABLE test_events (
  code TEXT NOT NULL REFERENCES test_runs (code),
  step TEXT NOT NULL,
  ref TEXT NOT NULL,
  -- Text or JSON, by step. See src/test-referral.ts.
  detail TEXT NOT NULL,
  seen_at TEXT NOT NULL,
  PRIMARY KEY (code, step, ref)
);
