-- The weekly summary email to the owner, and the admin's "Not recorded" page.

-- A sale that named a partner or a product and was not recorded: an unknown
-- code, a partner not yet approved, or a product the sale didn't name
-- properly. One row a sale, replaced if it is refused again and deleted once
-- it is recorded. Rows older than 90 days are deleted by the daily run. No
-- customer is named: `sale` is the invoice or payment intent id.
CREATE TABLE unrecorded (
  -- The sale's id is the key by itself: on a Stripe account several products
  -- share, each product's endpoint is sent the sale and may refuse it.
  sale TEXT PRIMARY KEY,
  -- The product whose endpoint refused it last.
  product TEXT NOT NULL,
  reason TEXT NOT NULL,
  -- The partner code the sale carried, if it got that far.
  code TEXT,
  seen_at TEXT NOT NULL
);

-- Things the service has to remember between runs: its own address ('origin',
-- as the admin was last opened at, for links in emails the daily run sends),
-- and when the summary was last sent ('summary_sent').
CREATE TABLE settings (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
