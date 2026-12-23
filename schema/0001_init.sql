-- The partner program's schema, for a new install.
-- Never edited once released: an install has this file on record as applied
-- and would not see the change. A change to the schema is a new file beside
-- it (0002_..., 0003_...), which an install that upgrades then applies.

CREATE TABLE charges (
  id TEXT PRIMARY KEY,
  payment_intent TEXT,
  -- NULL while only a dispute has named the charge: its event gives the
  -- disputed amount, not the charge's.
  amount INTEGER,
  -- Running total from the newest charge.refunded, and that event's time
  -- (unix seconds). It can go down: Stripe takes a failed refund back off.
  amount_refunded INTEGER NOT NULL DEFAULT 0,
  refunded_at INTEGER,
  -- When the daily run last asked Stripe about the charge (unix seconds),
  -- so it starts with the charges it has waited longest to ask about.
  refund_asked_at INTEGER,
  updated_at TEXT NOT NULL
);

CREATE TABLE codes (
  -- Lower case; letters, digits, '-' and '_', 4 to 64 characters.
  code TEXT PRIMARY KEY CHECK (code = lower(code) AND length(code) BETWEEN 4 AND 64),
  partner_id INTEGER NOT NULL REFERENCES partners (id),
  created_at TEXT NOT NULL,
  disabled_at TEXT
);

CREATE TABLE commissions (
  id TEXT PRIMARY KEY,
  public_id TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(8)))),
  parent_id TEXT REFERENCES commissions (id),
  product TEXT NOT NULL,
  partner_id INTEGER NOT NULL REFERENCES partners (id),
  code TEXT NOT NULL,
  plan TEXT NOT NULL,
  customer_ref TEXT,
  charge_id TEXT,
  payment_intent TEXT,
  -- What the payment put towards this sale, tax included. One payment can pay
  -- several invoices, so it can be less than the charge. NULL when unknown,
  -- and on adjustment rows.
  charged_cents INTEGER,
  basis_cents INTEGER NOT NULL,
  rate_bps INTEGER NOT NULL,
  currency TEXT NOT NULL,
  earned_cents INTEGER NOT NULL,
  amount_cents INTEGER NOT NULL,
  paid_at TEXT NOT NULL,
  window_at TEXT NOT NULL,
  -- The window, in months, the sale was recorded under: a later change to the
  -- product's terms doesn't apply to it. NULL when there is no limit.
  window_months INTEGER,
  payable_at TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'held' CHECK (state IN ('held', 'payable', 'paid', 'reversed')),
  reversed_reason TEXT,
  payout_id TEXT REFERENCES payouts (id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- A charge can have several disputes, each for all or part of it.
CREATE TABLE disputes (
  id TEXT PRIMARY KEY,
  charge_id TEXT NOT NULL,
  amount INTEGER NOT NULL,
  -- needs_response, under_review, won, lost, warning_*...
  status TEXT NOT NULL,
  -- The Stripe event time (unix seconds) the status came from, so an older
  -- event arriving late can't overwrite a newer status.
  status_at INTEGER NOT NULL
);

CREATE TABLE email_change_requests (
  partner_id INTEGER NOT NULL REFERENCES partners (id),
  requested_at TEXT NOT NULL
);

CREATE TABLE events (
  account TEXT NOT NULL,
  id TEXT NOT NULL,
  type TEXT NOT NULL,
  handled_at TEXT NOT NULL,
  PRIMARY KEY (account, id)
);

CREATE TABLE feed_tokens (
  token_hash TEXT PRIMARY KEY,
  partner_id INTEGER NOT NULL REFERENCES partners (id),
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT,
  label TEXT NOT NULL DEFAULT 'Token'
);

CREATE TABLE heartbeats (
  name TEXT PRIMARY KEY,
  day TEXT NOT NULL
);

CREATE TABLE login_links (
  token_hash TEXT PRIMARY KEY,
  partner_id INTEGER NOT NULL REFERENCES partners (id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  -- The hash of the session the link started: marks which request spent it.
  spent_by TEXT,
  -- What the link is for: a sign-in asked for on the portal, the welcome
  -- email's, or confirming a new sign-in email.
  purpose TEXT NOT NULL DEFAULT 'sign_in' CHECK (purpose IN ('sign_in', 'welcome', 'email_change')),
  -- Set on an email_change link: it was sent to that address, and using it
  -- makes the change (and signs in).
  new_email TEXT,
  CHECK ((purpose = 'email_change') = (new_email IS NOT NULL))
);

CREATE TABLE partner_rates (
  partner_id INTEGER NOT NULL REFERENCES partners (id),
  product TEXT NOT NULL,
  rate_bps INTEGER NOT NULL CHECK (rate_bps BETWEEN 0 AND 10000),
  set_at TEXT NOT NULL,
  PRIMARY KEY (partner_id, product)
);

CREATE TABLE partners (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  -- Login and contact. Compared case-folded, so stored lower case.
  email TEXT NOT NULL UNIQUE,
  paypal_email TEXT,
  -- When the partner last changed paypal_email in the portal, and the address
  -- it replaced: payouts to the new one wait a week (PAYPAL_CHANGE_HOLD_MS),
  -- unless the admin confirms it or sets the address themselves.
  paypal_changed_at TEXT,
  paypal_previous_email TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'disabled')),
  notes TEXT,
  created_at TEXT NOT NULL,
  approved_at TEXT,
  -- The code asked for on the application, in the form codes.code takes.
  requested_code TEXT CONSTRAINT requested_code
    CHECK (requested_code NOT GLOB '*[^-a-z0-9_]*' AND length(requested_code) BETWEEN 4 AND 64)
);

CREATE TABLE payouts (
  id TEXT PRIMARY KEY,
  partner_id INTEGER NOT NULL REFERENCES partners (id),
  amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL,
  paypal_ref TEXT NOT NULL,
  paid_at TEXT NOT NULL,
  -- The admin's email, from Cloudflare Access.
  created_by TEXT NOT NULL
);

CREATE TABLE refund_failures (
  id TEXT PRIMARY KEY,
  charge_id TEXT NOT NULL,
  amount INTEGER NOT NULL,
  -- Unix seconds: the refund's creation, and the event reporting its failure.
  created INTEGER NOT NULL,
  failed_at INTEGER NOT NULL
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  partner_id INTEGER NOT NULL REFERENCES partners (id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX charges_payment_intent ON charges (payment_intent);

CREATE UNIQUE INDEX codes_one_live_per_partner ON codes (partner_id) WHERE disabled_at IS NULL;

CREATE INDEX codes_partner ON codes (partner_id);

CREATE INDEX commissions_charge ON commissions (charge_id);

CREATE INDEX commissions_held ON commissions (payable_at) WHERE state = 'held';

CREATE INDEX commissions_parent ON commissions (parent_id);

CREATE INDEX commissions_partner ON commissions (partner_id, paid_at);

CREATE INDEX commissions_payable ON commissions (partner_id, currency) WHERE state = 'payable';

CREATE INDEX commissions_payment_intent ON commissions (payment_intent);

CREATE INDEX commissions_payout ON commissions (payout_id);

CREATE INDEX commissions_updated ON commissions (partner_id, updated_at);

CREATE INDEX commissions_window ON commissions (product, customer_ref, window_at);

CREATE INDEX disputes_charge ON disputes (charge_id);

CREATE INDEX email_change_requests_partner ON email_change_requests (partner_id, requested_at);

CREATE UNIQUE INDEX feed_tokens_live_label ON feed_tokens (partner_id, label) WHERE revoked_at IS NULL;

CREATE INDEX login_links_expires ON login_links (expires_at);

CREATE INDEX login_links_partner ON login_links (partner_id, purpose);

CREATE INDEX partners_requested_code ON partners (requested_code) WHERE status = 'pending';

CREATE INDEX payouts_partner ON payouts (partner_id, paid_at);

-- One payout per PayPal transaction, however its id was typed.
CREATE UNIQUE INDEX payouts_paypal_ref ON payouts (lower(paypal_ref));

CREATE INDEX refund_failures_charge ON refund_failures (charge_id);

CREATE INDEX sessions_expires ON sessions (expires_at);

CREATE INDEX sessions_partner ON sessions (partner_id);
