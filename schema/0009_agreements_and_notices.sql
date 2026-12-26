-- Partners' acceptances of the program's own terms: the config's agreement.
-- One row for each version a partner accepted. Rows are never changed.
CREATE TABLE agreements (
  partner_id INTEGER NOT NULL REFERENCES partners (id),
  -- The config's agreement.version and agreement.url when it was accepted.
  version TEXT NOT NULL,
  url TEXT NOT NULL,
  -- The partner's email at the time. On an application, it is as typed: no
  -- one has yet shown that they read its mail.
  email TEXT NOT NULL,
  accepted_at TEXT NOT NULL,
  accepted_in TEXT NOT NULL CHECK (accepted_in IN ('application', 'portal')),
  PRIMARY KEY (partner_id, version)
);

-- Emails the owner writes to every partner, such as a change of terms.
CREATE TABLE notices (
  -- Made with the preview, so sending the same preview twice is one notice.
  id TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  -- For a notice to partners who haven't accepted a version of the terms: that
  -- version. NULL when it is for every active partner.
  unaccepted_version TEXT,
  -- When the owner stopped it. NULL while it may go out.
  stopped_at TEXT,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL
);

-- Who each notice goes to, fixed when it is sent.
CREATE TABLE notice_recipients (
  notice_id TEXT NOT NULL REFERENCES notices (id),
  partner_id INTEGER NOT NULL REFERENCES partners (id),
  -- 'sending' is claimed by a run. 'failed' was refused, or its run was cut
  -- off, so it may have arrived: only the owner has it sent again. 'skipped'
  -- is a partner who was disabled, or accepted the terms, before their turn, or
  -- was still waiting when the notice was stopped.
  state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'sending', 'sent', 'failed', 'skipped')),
  tried_at TEXT,
  -- The address it was sent to.
  email TEXT,
  -- 1 once the weekly email has told the owner that this one failed.
  told INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (notice_id, partner_id)
);
