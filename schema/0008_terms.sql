-- Commission terms other than a percentage for some months (0.6.0): a fixed
-- amount for each payment, and paying on a customer's first payment only.

-- The fixed amount the whole sale earned, in the currency's smallest unit, on
-- each of the sale's rows. NULL on a sale that earned a percentage (rate_bps
-- then holds it), and on adjustment rows. A fixed sale has rate_bps 0.
ALTER TABLE commissions ADD COLUMN fixed_cents INTEGER;

-- How many of a customer's payments earned under the terms the sale was
-- recorded with, counted from their first. NULL when the terms went by
-- months instead (window_months), or had no limit.
ALTER TABLE commissions ADD COLUMN window_payments INTEGER;

-- A partner's own fixed amount for a product, beside partner_rates. It
-- replaces the product's amount in that currency, while the product pays
-- fixed amounts in it.
CREATE TABLE partner_amounts (
  partner_id INTEGER NOT NULL REFERENCES partners (id),
  product TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (currency = lower(currency) AND length(currency) = 3),
  cents INTEGER NOT NULL CHECK (cents >= 0),
  set_at TEXT NOT NULL,
  PRIMARY KEY (partner_id, product, currency)
);
