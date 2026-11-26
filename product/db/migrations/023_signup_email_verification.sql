ALTER TABLE pv.owners ADD COLUMN password_email_verified_at timestamptz;

CREATE TABLE pv.signup_email_links (
  digest text PRIMARY KEY,
  email text NOT NULL,
  audience text NOT NULL,
  destination text NOT NULL CHECK (destination IN ('desk','agents/link/dots')),
  expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '30 minutes')
);
CREATE INDEX signup_email_recipient ON pv.signup_email_links(email);
CREATE INDEX signup_email_expiry ON pv.signup_email_links(expires_at);
GRANT SELECT, INSERT, DELETE ON pv.signup_email_links TO pv_api;
