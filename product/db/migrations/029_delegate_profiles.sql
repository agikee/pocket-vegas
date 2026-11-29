-- Values never enter these tables. Each seat pins its owner's policy before
-- that host can prepare a copy for the newly claimed room.
ALTER TABLE pv.grants ADD COLUMN profile_fields text[] NOT NULL DEFAULT '{}',
  ADD COLUMN profile_revision integer NOT NULL DEFAULT 1,
  ADD COLUMN daily_limit integer NOT NULL DEFAULT 256 CHECK(daily_limit BETWEEN 1 AND 256);
ALTER TABLE pv.agents ADD COLUMN isolation_checked_at timestamptz;
GRANT UPDATE(profile_fields,profile_revision,daily_limit) ON pv.grants TO pv_api;
-- Admissions already hold shared grant locks. Keep usage outside those policy
-- rows so simultaneous receiver authorization cannot deadlock with a counter write.
CREATE TABLE pv.friend_request_usage (
  friendship uuid NOT NULL, owner_id uuid NOT NULL, usage_day date NOT NULL,
  daily_requests integer NOT NULL CHECK(daily_requests>0), PRIMARY KEY(friendship,owner_id),
  FOREIGN KEY(friendship,owner_id) REFERENCES pv.grants(friendship,owner_id) ON DELETE CASCADE
);
GRANT SELECT,INSERT,UPDATE(usage_day,daily_requests) ON pv.friend_request_usage TO pv_api;
GRANT UPDATE(isolation_checked_at) ON pv.agents TO pv_api;

CREATE TABLE pv.delegate_seats (
  request_id uuid REFERENCES pv.conversation_rooms ON DELETE CASCADE,
  side text CHECK(side IN ('sender','receiver')), agent uuid NOT NULL, owner_id uuid NOT NULL,
  friendship uuid NOT NULL, fields text[] NOT NULL, revision integer NOT NULL,
  public_key text, sent boolean NOT NULL DEFAULT false, PRIMARY KEY(request_id,side)
);
CREATE INDEX delegate_waiting_agent ON pv.delegate_seats(agent) WHERE public_key IS NOT NULL AND NOT sent;
GRANT SELECT,UPDATE(sent) ON pv.delegate_seats TO pv_api;

CREATE FUNCTION pv.pin_delegate_seats() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  INSERT INTO pv.delegate_seats(request_id,side,agent,owner_id,friendship,fields,revision)
  SELECT r.id, CASE WHEN g.owner_id=r.sender THEN 'sender' ELSE 'receiver' END,
    CASE WHEN g.owner_id=r.sender THEN r.agent_a ELSE r.agent_b END,g.owner_id,g.friendship,g.profile_fields,g.profile_revision
  FROM pv.requests r JOIN pv.grants g ON g.friendship=r.friend WHERE r.id=NEW.request_id
    AND g.owner_id IN(r.sender,r.recipient) ORDER BY g.owner_id FOR SHARE OF g;
  RETURN NEW;
END $$;
CREATE TRIGGER pin_delegate_seats AFTER INSERT ON pv.conversation_rooms
  FOR EACH ROW EXECUTE FUNCTION pv.pin_delegate_seats();

-- A revision change ends profile-bearing dialogue before the next dispatch,
-- even when a removed field has since been added back.
CREATE FUNCTION pv.profile_current(room uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE seat record;
BEGIN
 FOR seat IN SELECT d.revision,g.profile_revision FROM pv.delegate_seats d
    JOIN pv.grants g ON (g.friendship,g.owner_id)=(d.friendship,d.owner_id)
    WHERE d.request_id=room ORDER BY g.owner_id FOR SHARE OF g LOOP
   IF seat.revision<>seat.profile_revision THEN RETURN false; END IF;
 END LOOP;
 RETURN true;
END $$;
CREATE FUNCTION pv.room_profile_fields(room uuid,cap uuid) RETURNS TABLE(side text,fields text[])
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT d.side,d.fields FROM pv.delegate_seats d JOIN pv.room_slots s USING(request_id)
  WHERE d.request_id=room AND s.backend=pg_backend_pid() AND s.capability=cap AND pv.profile_current(room)
$$;
CREATE FUNCTION pv.profile_key(room uuid,cap uuid,pub text) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
  UPDATE pv.delegate_seats d SET public_key=pub FROM pv.room_slots s
  WHERE d.request_id=room AND s.request_id=room AND s.backend=pg_backend_pid() AND s.capability=cap
    AND cardinality(array_remove(d.fields,'room_opening'))>0
$$;
REVOKE ALL ON FUNCTION pv.pin_delegate_seats(),pv.profile_current(uuid),pv.room_profile_fields(uuid,uuid),pv.profile_key(uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pv.profile_current(uuid),pv.room_profile_fields(uuid,uuid),pv.profile_key(uuid,uuid,text) TO pv_room;
GRANT EXECUTE ON FUNCTION pv.profile_current(uuid) TO pv_api;

-- A room that is released, cancelled or reaped no longer needs its per-room
-- field names. Owner-configured future policy stays only on the friendship.
CREATE FUNCTION pv.discard_delegate_copy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 DELETE FROM pv.delegate_seats WHERE request_id=OLD.request_id;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION pv.discard_delegate_copy() FROM PUBLIC;
CREATE TRIGGER discard_finished_profiles AFTER DELETE ON pv.room_jobs
  FOR EACH ROW EXECUTE FUNCTION pv.discard_delegate_copy();
CREATE TRIGGER discard_abandoned_profiles AFTER DELETE ON pv.answers
  FOR EACH ROW EXECUTE FUNCTION pv.discard_delegate_copy();
