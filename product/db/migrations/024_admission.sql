CREATE TABLE pv.signup_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  digest text UNIQUE NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '7 days'),
  email_digest text,
  used_at timestamptz,
  revoked_at timestamptz
);
GRANT SELECT,UPDATE(email_digest,used_at) ON pv.signup_invitations TO pv_api;

ALTER TABLE pv.signup_email_links ADD COLUMN invite_digest text REFERENCES pv.signup_invitations(digest),
  ADD COLUMN retry_nonce uuid, ADD COLUMN delivered boolean NOT NULL DEFAULT false;
CREATE TABLE pv.signup_email_health (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  last_accepted timestamptz, last_uncertain timestamptz, last_rejected timestamptz
);
INSERT INTO pv.signup_email_health(singleton) VALUES(true);
GRANT SELECT, UPDATE ON pv.signup_email_health TO pv_api;

CREATE TABLE pv.owner_daily_limits (
  operation text PRIMARY KEY, ceiling integer NOT NULL CHECK(ceiling>0)
);
INSERT INTO pv.owner_daily_limits VALUES('friend',20),('conversation',256);
GRANT SELECT ON pv.owner_daily_limits TO pv_api;
CREATE TABLE pv.owner_daily_usage (
  owner_id uuid NOT NULL REFERENCES pv.owners, operation text NOT NULL CHECK(operation IN ('friend','conversation')),
  day date NOT NULL, hits integer NOT NULL,
  PRIMARY KEY(owner_id,operation)
);
GRANT SELECT,INSERT,UPDATE ON pv.owner_daily_usage TO pv_api;
GRANT UPDATE(delivered) ON pv.signup_email_links TO pv_api;

CREATE FUNCTION pv.signup_operator_health()
RETURNS TABLE(current_schema boolean,last_accepted timestamptz,last_uncertain timestamptz,last_rejected timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT EXISTS(SELECT FROM pv.migrations WHERE name='024_admission.sql'),
    h.last_accepted,h.last_uncertain,h.last_rejected FROM pv.signup_email_health h WHERE singleton
$$;
REVOKE ALL ON FUNCTION pv.signup_operator_health() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pv.signup_operator_health() TO pv_api;
