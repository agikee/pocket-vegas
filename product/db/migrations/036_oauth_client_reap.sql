-- 036_oauth_client_reap.sql
-- Prune stale, unreferenced RFC 7591 OAuth clients in pv.reap(), and notify
-- pv-api whenever a browser session is deleted (logout, password reset, account
-- deletion, or operator suspension) so open SSE streams close immediately.

ALTER FUNCTION pv.reap() RENAME TO reap_conversations;
REVOKE EXECUTE ON FUNCTION pv.reap_conversations() FROM pv_decision;
CREATE FUNCTION pv.reap() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 PERFORM pv.reap_conversations();
 DELETE FROM pv.oauth_clients c
 WHERE c.created_at < clock_timestamp() - interval '24 hours'
   AND NOT EXISTS (SELECT 1 FROM pv.hosted_grants g WHERE g.client_id = c.client_id);
END $$;
REVOKE ALL ON FUNCTION pv.reap_conversations(), pv.reap() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pv.reap() TO pv_decision;

CREATE FUNCTION pv.emit_session_revoke_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
 PERFORM pg_notify('pv_owner_events', OLD.owner_id::text || ':revoke:' || OLD.digest);
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION pv.emit_session_revoke_event() FROM PUBLIC;
CREATE TRIGGER emit_session_revoke_event AFTER DELETE ON pv.sessions
 FOR EACH ROW EXECUTE FUNCTION pv.emit_session_revoke_event();
