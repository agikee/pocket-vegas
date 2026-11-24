ALTER TABLE pv.room_jobs ADD COLUMN policy_version integer NOT NULL DEFAULT 1,
 ADD COLUMN enqueued_at timestamptz NOT NULL DEFAULT statement_timestamp();
-- A slot outlives withdrawal and decision cleanup until the guest has exited.
-- Its owning database session disappears on worker loss; a claimed job is never replayed.
CREATE TABLE pv.room_slots (
 slot integer PRIMARY KEY, request_id uuid UNIQUE, capability uuid UNIQUE,
 friend uuid, backend integer, connected_at timestamptz
);
INSERT INTO pv.room_slots(slot) SELECT generate_series(1,4);

CREATE FUNCTION pv.claim_room_v1() RETURNS TABLE(id uuid,claim uuid,policy integer,queue_ms double precision)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE free_slot integer; next_job record; cap uuid;
BEGIN
 IF NOT pg_try_advisory_xact_lock(317881143) THEN RETURN; END IF;
 UPDATE pv.room_slots s SET request_id=NULL,capability=NULL,friend=NULL,backend=NULL,connected_at=NULL
 WHERE backend IS NOT NULL AND NOT EXISTS (
   SELECT 1 FROM pg_stat_activity a WHERE a.pid=s.backend AND a.backend_start=s.connected_at);
 SELECT min(slot) INTO free_slot FROM pv.room_slots WHERE backend IS NULL;
 IF free_slot IS NULL THEN RETURN; END IF;
 SELECT j.request_id,j.policy_version,j.enqueued_at,r.friend INTO next_job
 FROM pv.room_jobs j JOIN pv.requests r ON r.id=j.request_id
 WHERE j.claim IS NULL AND j.policy_version=1 AND r.status='approved'
 AND r.cutoff>clock_timestamp()+interval '250 milliseconds'
 AND (SELECT count(*) FROM pv.room_slots s WHERE s.friend=r.friend)<2
 ORDER BY (SELECT count(*) FROM pv.room_slots s WHERE s.friend=r.friend),r.cutoff,r.id
 LIMIT 1 FOR UPDATE OF j SKIP LOCKED;
 IF NOT FOUND THEN RETURN; END IF;
 cap=gen_random_uuid();
 UPDATE pv.room_slots SET request_id=next_job.request_id,capability=cap,friend=next_job.friend,
   backend=pg_backend_pid(),connected_at=(SELECT backend_start FROM pg_stat_activity WHERE pid=pg_backend_pid())
   WHERE slot=free_slot;
 UPDATE pv.room_jobs SET claim=cap,started_at=clock_timestamp() WHERE request_id=next_job.request_id;
 RETURN QUERY SELECT next_job.request_id,cap,next_job.policy_version,
   (1000*extract(epoch FROM clock_timestamp()-next_job.enqueued_at))::double precision;
END $$;

CREATE OR REPLACE FUNCTION pv.claim_room() RETURNS TABLE(id uuid,claim uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT id,claim FROM pv.claim_room_v1()
$$;
ALTER FUNCTION pv.room_inputs(uuid,uuid,text) RENAME TO authorized_room_inputs;
REVOKE EXECUTE ON FUNCTION pv.authorized_room_inputs(uuid,uuid,text) FROM pv_room;
CREATE FUNCTION pv.room_inputs(room uuid, capability uuid, notice text)
RETURNS TABLE(option_count integer,options_a integer[],options_b integer[],cutoff timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM pv.room_slots s JOIN pg_stat_activity a ON a.pid=s.backend AND a.backend_start=s.connected_at
    WHERE s.request_id=room AND s.capability=$2 AND s.backend=pg_backend_pid()) THEN
   RETURN QUERY SELECT * FROM pv.authorized_room_inputs(room,capability,notice);
 END IF;
END $$;
CREATE OR REPLACE FUNCTION pv.finish_room(room uuid, capability uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 DELETE FROM pv.room_jobs WHERE request_id=room AND claim=capability;
 UPDATE pv.room_slots SET request_id=NULL,capability=NULL,friend=NULL,backend=NULL,connected_at=NULL
 WHERE request_id=room AND pv.room_slots.capability=$2;
END $$;
REVOKE ALL ON FUNCTION pv.claim_room_v1(),pv.room_inputs(uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pv.claim_room_v1(),pv.room_inputs(uuid,uuid,text) TO pv_room;
