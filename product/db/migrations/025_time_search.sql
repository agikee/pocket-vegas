-- The public key expires with the claimed job. The private key lives in the
-- claiming worker. Only an encrypted notification crosses the database.
ALTER TABLE pv.meeting_routes ADD COLUMN find_time boolean NOT NULL DEFAULT false;
ALTER TABLE pv.room_jobs ADD COLUMN expects_opening boolean NOT NULL DEFAULT false,
  ADD COLUMN opening_key text, ADD COLUMN opening_sent boolean NOT NULL DEFAULT false;
GRANT SELECT(request_id,opening_key,opening_sent), UPDATE(expects_opening,opening_sent) ON pv.room_jobs TO pv_api;

CREATE FUNCTION pv.prepare_opening(room uuid, capability uuid, pub text) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
 UPDATE pv.room_jobs j SET opening_key=pub
 FROM pv.room_slots s WHERE j.request_id=room AND j.claim=capability
   AND s.request_id=room AND s.capability=capability AND s.backend=pg_backend_pid()
   AND j.expects_opening AND (pub IS NULL OR j.opening_key IS NULL) RETURNING true
$$;
REVOKE ALL ON FUNCTION pv.prepare_opening(uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pv.prepare_opening(uuid,uuid,text) TO pv_room;

CREATE FUNCTION pv.claim_room_v2() RETURNS TABLE(id uuid,claim uuid,policy integer,queue_ms double precision,expects_opening boolean)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT c.*, EXISTS(SELECT 1 FROM pv.room_jobs j WHERE j.request_id=c.id AND j.expects_opening)
 FROM pv.claim_room_v1() c
$$;
REVOKE ALL ON FUNCTION pv.claim_room_v2() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pv.claim_room_v2() TO pv_room;
