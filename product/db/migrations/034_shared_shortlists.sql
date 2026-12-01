-- Only the chosen host can decrypt the offered labels. Keep the digest after
-- intake closes so a retried start cannot replace or resurrect the envelope.
CREATE TABLE pv.shared_shortlists (
  request_id uuid PRIMARY KEY REFERENCES pv.conversation_rooms ON DELETE CASCADE,
  route_version text NOT NULL CHECK (route_version ~ '^[0-9a-f]{64}$'),
  envelope_digest bytea NOT NULL CHECK (octet_length(envelope_digest)=32),
  envelope bytea CHECK (octet_length(envelope) BETWEEN 61 AND 4096)
);
GRANT SELECT,INSERT ON pv.shared_shortlists TO pv_api;

CREATE FUNCTION pv.discard_shortlist() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  UPDATE pv.shared_shortlists SET envelope=NULL
  WHERE request_id=OLD.request_id AND envelope IS NOT NULL;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION pv.discard_shortlist() FROM PUBLIC;
-- The decision reaper deletes answers for expired requests and invalid
-- conversation authority. Either chat can also revoke its seat immediately.
CREATE TRIGGER discard_abandoned_shortlist AFTER DELETE ON pv.answers
  FOR EACH ROW EXECUTE FUNCTION pv.discard_shortlist();
CREATE TRIGGER discard_revoked_shortlist AFTER UPDATE OF revoked_at ON pv.conversation_seats
  FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL)
  EXECUTE FUNCTION pv.discard_shortlist();

CREATE FUNCTION pv.close_shortlist_intake() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  UPDATE pv.shared_shortlists SET envelope=NULL
  WHERE request_id=OLD.id AND envelope IS NOT NULL;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION pv.close_shortlist_intake() FROM PUBLIC;
CREATE TRIGGER close_shortlist_intake AFTER UPDATE OF status ON pv.requests
  FOR EACH ROW WHEN (OLD.status='pending' AND NEW.status<>'pending' AND OLD.conversation_scoped)
  EXECUTE FUNCTION pv.close_shortlist_intake();
