-- A practice peer belongs to exactly one real owner. It has no sign-in identity.
ALTER TABLE pv.owners ADD COLUMN practice_for uuid UNIQUE REFERENCES pv.owners(id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE pv.owners DROP CONSTRAINT owner_has_login, ADD CONSTRAINT owner_has_login CHECK (
 (practice_for IS NULL AND (password_hash IS NOT NULL OR google_subject IS NOT NULL)) OR
 (practice_for IS NOT NULL AND practice_for<>id AND password_hash IS NULL AND google_subject IS NULL)
);
GRANT INSERT(practice_for) ON pv.owners TO pv_api;

CREATE FUNCTION pv.erase_practice_partner() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE partner uuid;
BEGIN
 SELECT id INTO partner FROM pv.owners WHERE practice_for=OLD.id;
 IF FOUND THEN PERFORM pv.erase_owner_records(partner); END IF;
 RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION pv.erase_practice_partner() FROM PUBLIC;
CREATE TRIGGER erase_practice_partner AFTER DELETE ON pv.owners
 FOR EACH ROW WHEN (OLD.practice_for IS NULL) EXECUTE FUNCTION pv.erase_practice_partner();

-- The protected queue tag comes from the actual paired destination. Older
-- supervisors claim only version 1, so a mixed rollout cannot send practice to a model.
CREATE FUNCTION pv.mark_practice_job() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF EXISTS(SELECT FROM pv.requests r JOIN pv.owners o ON o.id=r.recipient
           WHERE r.id=NEW.request_id AND o.practice_for=r.sender) THEN
   NEW.policy_version=2;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION pv.mark_practice_job() FROM PUBLIC;
CREATE TRIGGER mark_practice_job BEFORE INSERT ON pv.room_jobs
 FOR EACH ROW EXECUTE FUNCTION pv.mark_practice_job();

CREATE FUNCTION pv.claim_room_types(supported integer[])
RETURNS TABLE(id uuid,claim uuid,policy integer,queue_ms double precision,expects_opening boolean,practice boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE free_slot integer; next_job record; cap uuid;
BEGIN
 IF NOT pg_try_advisory_xact_lock(317881143) THEN RETURN; END IF;
 UPDATE pv.room_slots s SET request_id=NULL,capability=NULL,friend=NULL,backend=NULL,connected_at=NULL
 WHERE backend IS NOT NULL AND NOT EXISTS (
   SELECT FROM pg_stat_activity a WHERE a.pid=s.backend AND a.backend_start=s.connected_at);
 SELECT min(slot) INTO free_slot FROM pv.room_slots WHERE backend IS NULL;
 IF free_slot IS NULL THEN RETURN; END IF;
 SELECT j.request_id,j.policy_version,j.enqueued_at,j.expects_opening,r.friend INTO next_job
 FROM pv.room_jobs j JOIN pv.requests r ON r.id=j.request_id
 WHERE j.claim IS NULL AND j.policy_version=ANY(supported)
 AND r.status='approved' AND r.cutoff>clock_timestamp()+interval '250 milliseconds'
 AND (SELECT count(*) FROM pv.room_slots s WHERE s.friend=r.friend)<2
 ORDER BY (SELECT count(*) FROM pv.room_slots s WHERE s.friend=r.friend),r.cutoff,r.id
 LIMIT 1 FOR UPDATE OF j SKIP LOCKED;
 IF NOT FOUND THEN RETURN; END IF;
 cap=gen_random_uuid();
 UPDATE pv.room_slots SET request_id=next_job.request_id,capability=cap,friend=next_job.friend,
   backend=pg_backend_pid(),connected_at=(SELECT backend_start FROM pg_stat_activity WHERE pid=pg_backend_pid())
   WHERE slot=free_slot;
 UPDATE pv.room_jobs SET claim=cap,started_at=clock_timestamp() WHERE request_id=next_job.request_id;
 RETURN QUERY SELECT next_job.request_id,cap,1,
   (1000*extract(epoch FROM clock_timestamp()-next_job.enqueued_at))::double precision,
   next_job.expects_opening,next_job.policy_version=2;
END $$;
REVOKE ALL ON FUNCTION pv.claim_room_types(integer[]) FROM PUBLIC;

CREATE FUNCTION pv.claim_room_v3(practice_only boolean)
RETURNS TABLE(id uuid,claim uuid,policy integer,queue_ms double precision,expects_opening boolean,practice boolean)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT * FROM pv.claim_room_types(CASE WHEN practice_only THEN ARRAY[2] ELSE ARRAY[1,2] END)
$$;
-- Keep existing deployments and staging probes on the same slot allocator.
CREATE OR REPLACE FUNCTION pv.claim_room_v1() RETURNS TABLE(id uuid,claim uuid,policy integer,queue_ms double precision)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT c.id,c.claim,c.policy,c.queue_ms FROM pv.claim_room_types(ARRAY[1]) c
$$;
REVOKE ALL ON FUNCTION pv.claim_room_v3(boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pv.claim_room_v3(boolean) TO pv_room;

-- Only the worker holding this room's database session can certify completion.
-- A receipt for practice is meaningful only if the actual guest finished its turns.
CREATE TABLE pv.practice_runs (
 request_id uuid PRIMARY KEY REFERENCES pv.requests(id) ON DELETE CASCADE,
 finished boolean NOT NULL DEFAULT false
);
GRANT INSERT(request_id) ON pv.practice_runs TO pv_api;
CREATE FUNCTION pv.complete_practice(room uuid, capability uuid) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
 UPDATE pv.practice_runs p SET finished=true FROM pv.room_slots s
 WHERE p.request_id=room AND s.request_id=room AND s.capability=$2 AND s.backend=pg_backend_pid()
$$;
REVOKE ALL ON FUNCTION pv.complete_practice(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pv.complete_practice(uuid,uuid) TO pv_room;
CREATE FUNCTION pv.guard_practice_receipt() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF EXISTS(SELECT FROM pv.practice_runs p WHERE p.request_id=NEW.id AND NOT p.finished) THEN
   NEW.outcome='unavailable'; NEW.option=NULL;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION pv.guard_practice_receipt() FROM PUBLIC;
CREATE TRIGGER guard_practice_receipt BEFORE INSERT ON pv.receipts
 FOR EACH ROW EXECUTE FUNCTION pv.guard_practice_receipt();
CREATE OR REPLACE FUNCTION pv.room_health() RETURNS TABLE (
 capacity integer, active integer, waiting bigint, oldest_wait_ms double precision
) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 WITH pending AS (
   SELECT j.enqueued_at FROM pv.room_jobs j JOIN pv.requests r ON r.id=j.request_id
    WHERE j.claim IS NULL AND j.policy_version IN (1,2) AND r.status='approved' AND r.cutoff>statement_timestamp()
 )
 SELECT (SELECT count(*)::integer FROM pv.room_slots),
   (SELECT count(*)::integer FROM pv.room_slots s JOIN pg_stat_activity a
     ON a.pid=s.backend AND a.backend_start=s.connected_at),
   count(*),coalesce(1000*extract(epoch FROM statement_timestamp()-min(enqueued_at)),0)::double precision
 FROM pending
$$;
