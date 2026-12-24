-- Sites a partner has let read their earnings: the config's connect, and
-- "Connect" in spec/README.md.

-- Live approvals and nothing else: a row is made when the partner approves,
-- and deleted when the grant ends.
CREATE TABLE grants (
  -- The SHA-256 of the grant id, which the site chose and holds. The id reads
  -- nothing without a request the site has signed.
  id_hash TEXT PRIMARY KEY,
  partner_id INTEGER NOT NULL REFERENCES partners (id),
  -- The site's origin, like "https://partnerkit.net".
  site TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  last_used_at TEXT,
  -- A site holds one grant a partner.
  UNIQUE (partner_id, site)
);

-- One row for each approval email. Kept for the day it counts towards the
-- partner's daily limit, whatever became of the request.
CREATE TABLE grant_requests (
  -- The hash of the token in the email's link.
  token_hash TEXT PRIMARY KEY,
  -- The grant the link approves.
  id_hash TEXT NOT NULL,
  partner_id INTEGER NOT NULL REFERENCES partners (id),
  site TEXT NOT NULL,
  asked_at TEXT NOT NULL,
  -- When the link was used, or stopped being any use. NULL while it works.
  closed_at TEXT
);

CREATE INDEX grant_requests_partner ON grant_requests (partner_id, asked_at);

CREATE INDEX grant_requests_grant ON grant_requests (id_hash);
