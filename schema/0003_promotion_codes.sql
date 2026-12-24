-- Sales credited through a Stripe promotion code: the product config's
-- promotionCodes.

-- The promotion code the customer typed, as Stripe has it, when that is how
-- the sale found its partner. NULL for a sale that came by a link, and on
-- adjustment rows.
ALTER TABLE commissions ADD COLUMN promotion_code TEXT;

-- Which partner a subscription's payments go to because of a promotion code.
-- The code counts when it is on the subscription's first invoice, which can
-- be for nothing (a free first month), and a discount that applies once is on
-- that invoice only. So the later invoices find the partner here.
CREATE TABLE promotion_credits (
  product TEXT NOT NULL,
  -- The Stripe subscription.
  subscription TEXT NOT NULL,
  -- The partner's code, as in codes.code.
  code TEXT NOT NULL,
  promotion_code TEXT NOT NULL,
  PRIMARY KEY (product, subscription)
);
