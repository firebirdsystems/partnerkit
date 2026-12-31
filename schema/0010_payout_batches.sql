-- Payouts recorded several at a time, each time under an id made with the
-- review. A second press of the button has the same id, and is refused.
CREATE TABLE payout_batches (
  id TEXT PRIMARY KEY,
  recorded_at TEXT NOT NULL
);

-- Emails telling partners of payouts that were recorded several at a time. They
-- go out a few at a time, so one is kept here until it is sent. A payout
-- recorded alone has its email sent at once, and never has a row.
CREATE TABLE payout_emails (
  payout_id TEXT PRIMARY KEY REFERENCES payouts (id),
  -- 1 if the payment went through PayPal, and the address it went to when that
  -- is known.
  paypal INTEGER NOT NULL,
  paypal_email TEXT,
  -- 'sending' is claimed by a run. 'failed' was refused, or its run was cut
  -- off, so it may have arrived: only the owner has it sent again.
  state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'sending', 'failed')),
  tried_at TEXT
);
