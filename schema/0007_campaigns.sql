-- Campaigns: a partner's extra codes, each named for where its link is posted
-- ("Spring newsletter" as sarah-spring), so sales can be told apart by link.
-- Also daily click counts, and what a connected site may read.

-- The campaign's name, as the partner typed it. NULL on a partner's main code.
-- On a campaign, disabled_at means archived: hidden in the portal, and its
-- links still credit the partner, as a retired main code's do.
ALTER TABLE codes ADD COLUMN campaign TEXT CHECK (length(campaign) BETWEEN 1 AND 60);

-- Still one live main code a partner. Campaigns don't count.
DROP INDEX codes_one_live_per_partner;

CREATE UNIQUE INDEX codes_one_live_per_partner ON codes (partner_id) WHERE disabled_at IS NULL AND campaign IS NULL;

-- Names are unique for each partner, ignoring case, archived ones included.
CREATE UNIQUE INDEX codes_campaign_name ON codes (partner_id, campaign COLLATE NOCASE) WHERE campaign IS NOT NULL;

-- Visits by partners' links each day (UTC), for products with countClicks.
CREATE TABLE clicks (
  day TEXT NOT NULL,
  code TEXT NOT NULL REFERENCES codes (code),
  product TEXT NOT NULL,
  n INTEGER NOT NULL,
  -- Product first, to find the day its counting began.
  PRIMARY KEY (product, day, code)
);

CREATE INDEX clicks_code ON clicks (code);

-- What the partner agreed the site may read: 'totals' is the feed's summary, and
-- 'campaigns' adds their results by campaign.
ALTER TABLE grants ADD COLUMN scope TEXT NOT NULL DEFAULT 'totals' CHECK (scope IN ('totals', 'campaigns'));

-- What the approval email's link asks for.
ALTER TABLE grant_requests ADD COLUMN scope TEXT NOT NULL DEFAULT 'totals' CHECK (scope IN ('totals', 'campaigns'));
