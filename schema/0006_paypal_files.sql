-- PayPal files: the Payouts page makes a file of balances to upload to PayPal
-- Payouts, one currency to a file, and remembers each payment in it until a
-- payout is recorded for it. While a currency has a row with no payout, its
-- file is open: no other is made, so no balance is sent twice, and each
-- payment is recorded as the file has it, not as the balance is later.

CREATE TABLE paypal_file_rows (
  currency TEXT NOT NULL,
  partner_id INTEGER NOT NULL REFERENCES partners (id),
  -- The address and the amount as the file has them.
  paypal_email TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  -- When the file was made: the same on every row of it.
  made_at TEXT NOT NULL,
  -- The payout the admin recorded as this payment, of this amount. Set in the
  -- batch that records the payout. Another payout to the partner, such as one
  -- sent by hand meanwhile, leaves it empty.
  payout_id TEXT REFERENCES payouts (id),
  -- One file to a currency, and one payment to a partner in it.
  PRIMARY KEY (currency, partner_id)
);
