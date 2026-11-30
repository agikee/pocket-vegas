-- Lightweight owner-scoped live console notifications over PostgreSQL LISTEN/NOTIFY.
-- Payloads carry only the owner UUID, a coarse view category, and an optional release delay
-- in milliseconds (never handles, selections, profile values, or dialogue).

CREATE FUNCTION pv.notify_owner_event(target uuid, kind text, delay_ms integer DEFAULT 0) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
 IF target IS NULL THEN RETURN; END IF;
 IF delay_ms > 0 THEN
   PERFORM pg_notify('pv_owner_events', target::text || ':' || kind || ':' || delay_ms::text);
 ELSE
   PERFORM pg_notify('pv_owner_events', target::text || ':' || kind);
 END IF;
END $$;
REVOKE ALL ON FUNCTION pv.notify_owner_event(uuid, text, integer) FROM PUBLIC;

CREATE FUNCTION pv.emit_friendship_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE row_rec record;
BEGIN
 row_rec := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
 PERFORM pv.notify_owner_event(row_rec.sender, 'friends', 0);
 PERFORM pv.notify_owner_event(row_rec.recipient, 'friends', 0);
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION pv.emit_friendship_event() FROM PUBLIC;
CREATE TRIGGER emit_friendship_event AFTER INSERT OR UPDATE OR DELETE ON pv.friendships
 FOR EACH ROW EXECUTE FUNCTION pv.emit_friendship_event();

CREATE FUNCTION pv.emit_grant_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE pair record;
BEGIN
 SELECT sender, recipient INTO pair FROM pv.friendships WHERE id = NEW.friendship;
 IF FOUND THEN
   PERFORM pv.notify_owner_event(pair.sender, 'friends', 0);
   PERFORM pv.notify_owner_event(pair.recipient, 'friends', 0);
 END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION pv.emit_grant_event() FROM PUBLIC;
CREATE TRIGGER emit_grant_event AFTER UPDATE ON pv.grants
 FOR EACH ROW EXECUTE FUNCTION pv.emit_grant_event();

CREATE FUNCTION pv.emit_agent_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE row_rec record;
BEGIN
 row_rec := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
 PERFORM pv.notify_owner_event(row_rec.owner_id, 'agents', 0);
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION pv.emit_agent_event() FROM PUBLIC;
CREATE TRIGGER emit_agent_event AFTER INSERT OR UPDATE OR DELETE ON pv.agents
 FOR EACH ROW EXECUTE FUNCTION pv.emit_agent_event();

CREATE FUNCTION pv.emit_agent_child_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE target uuid; agent_id uuid;
BEGIN
 agent_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.agent ELSE NEW.agent END;
 SELECT owner_id INTO target FROM pv.agents WHERE id = agent_id;
 IF FOUND THEN
   PERFORM pv.notify_owner_event(target, 'agents', 0);
 END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION pv.emit_agent_child_event() FROM PUBLIC;
CREATE TRIGGER emit_agent_check_event AFTER INSERT OR UPDATE OR DELETE ON pv.agent_checks
 FOR EACH ROW EXECUTE FUNCTION pv.emit_agent_child_event();
CREATE TRIGGER emit_meeting_key_event AFTER INSERT OR UPDATE OR DELETE ON pv.meeting_keys
 FOR EACH ROW EXECUTE FUNCTION pv.emit_agent_child_event();

CREATE FUNCTION pv.emit_request_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE row_rec record;
BEGIN
 row_rec := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
 PERFORM pv.notify_owner_event(row_rec.sender, 'requests', 0);
 PERFORM pv.notify_owner_event(row_rec.recipient, 'requests', 0);
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION pv.emit_request_event() FROM PUBLIC;
CREATE TRIGGER emit_request_event AFTER INSERT OR UPDATE OR DELETE ON pv.requests
 FOR EACH ROW EXECUTE FUNCTION pv.emit_request_event();

-- Receipts honor the scheduled release_at hold: emit the remaining hold duration so
-- pv-api waits until release_at before pushing a receipts update to owner SSE streams.
CREATE FUNCTION pv.emit_receipt_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE req record; hold_ms integer;
BEGIN
 SELECT sender, recipient, release_at INTO req FROM pv.requests WHERE id = NEW.id;
 IF FOUND THEN
   hold_ms := GREATEST(0, ceil(1000 * extract(epoch FROM coalesce(req.release_at, clock_timestamp()) - clock_timestamp()))::integer);
   PERFORM pv.notify_owner_event(req.sender, 'receipts', hold_ms);
   PERFORM pv.notify_owner_event(req.recipient, 'receipts', hold_ms);
 END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION pv.emit_receipt_event() FROM PUBLIC;
CREATE TRIGGER emit_receipt_event AFTER INSERT ON pv.receipts
 FOR EACH ROW EXECUTE FUNCTION pv.emit_receipt_event();
