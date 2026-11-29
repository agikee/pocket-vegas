-- Empty wake signals. The durable queues and fixed release times remain authoritative.
CREATE FUNCTION pv.wake_queue() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 PERFORM pg_notify(TG_ARGV[0],'');
 RETURN NULL;
END $$;
CREATE TRIGGER wake_room_workers AFTER INSERT ON pv.room_jobs FOR EACH STATEMENT
 EXECUTE FUNCTION pv.wake_queue('pv_room_work');
CREATE TRIGGER wake_free_slot AFTER UPDATE ON pv.room_slots FOR EACH ROW
 WHEN (OLD.backend IS NOT NULL AND NEW.backend IS NULL) EXECUTE FUNCTION pv.wake_queue('pv_room_work');
CREATE TRIGGER wake_decision_workers AFTER INSERT OR UPDATE OF cutoff ON pv.decision_jobs
 FOR EACH STATEMENT EXECUTE FUNCTION pv.wake_queue('pv_decision_work');

CREATE FUNCTION pv.next_decision_ms() RETURNS double precision LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT extract(epoch FROM (min(cutoff)-statement_timestamp()))::double precision*1000 FROM pv.decision_jobs
$$;

-- One admission counter for every live provider and worker. The admin can change the
-- ceiling without restarting services. A reservation commits before any network IO.
CREATE TABLE pv.model_allowance (
 singleton boolean PRIMARY KEY CHECK(singleton), daily_turn_limit integer NOT NULL CHECK(daily_turn_limit>=0),
 usage_day date NOT NULL, reserved integer NOT NULL CHECK(reserved>=0)
);
INSERT INTO pv.model_allowance VALUES (true,256,(clock_timestamp() AT TIME ZONE 'UTC')::date,0);
CREATE FUNCTION pv.reserve_model_turn(room uuid,cap uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE today date=(clock_timestamp() AT TIME ZONE 'UTC')::date;
BEGIN
 IF NOT EXISTS (SELECT FROM pv.room_jobs j JOIN pv.room_slots s ON s.request_id=j.request_id
   WHERE j.request_id=room AND j.claim=cap AND s.capability=cap AND s.backend=pg_backend_pid() AND j.policy_version=1) THEN RETURN false; END IF;
 UPDATE pv.model_allowance SET usage_day=today,reserved=CASE WHEN usage_day=today THEN reserved+1 ELSE 1 END
   WHERE singleton AND daily_turn_limit>0 AND usage_day<=today AND (usage_day<today OR reserved<daily_turn_limit);
 RETURN FOUND;
END $$;

CREATE TABLE pv.room_operations (
 singleton boolean PRIMARY KEY CHECK(singleton), last_worker timestamptz, last_live_worker timestamptz,
 last_completed timestamptz,last_failure timestamptz,last_missed timestamptz,
 completed bigint NOT NULL DEFAULT 0,failed bigint NOT NULL DEFAULT 0,missed bigint NOT NULL DEFAULT 0
);
INSERT INTO pv.room_operations(singleton) VALUES(true);
-- A release transaction only touches its own backend counter. Independent
-- SKIP LOCKED decision batches can commit while a peer holds a completed job.
CREATE TABLE pv.pending_room_misses (
 backend integer PRIMARY KEY, missed bigint NOT NULL, latest timestamptz NOT NULL
);
CREATE FUNCTION pv.fold_room_misses() RETURNS void LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
 WITH available AS (
   SELECT backend FROM pv.pending_room_misses ORDER BY backend LIMIT 256 FOR UPDATE SKIP LOCKED
 ), drained AS (
   DELETE FROM pv.pending_room_misses p USING available a WHERE p.backend=a.backend RETURNING p.missed,p.latest
 ), tally AS (SELECT sum(missed) AS n,max(latest) AS latest FROM drained)
 UPDATE pv.room_operations o SET missed=o.missed+t.n,last_missed=greatest(o.last_missed,t.latest)
 FROM tally t WHERE o.singleton AND t.n IS NOT NULL
$$;
CREATE FUNCTION pv.beat_room(live boolean) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
 UPDATE pv.room_operations SET last_worker=clock_timestamp(),
   last_live_worker=CASE WHEN live THEN clock_timestamp() ELSE last_live_worker END WHERE singleton
$$;

CREATE FUNCTION pv.observe_room_finish(room uuid,cap uuid,reason text,is_practice boolean) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF NOT EXISTS (SELECT FROM pv.room_slots WHERE request_id=room AND capability=cap AND backend=pg_backend_pid()) THEN RETURN; END IF;
 PERFORM pv.finish_room(room,cap);
 -- Scripted completions must never clear a live processor failure.
 IF NOT is_practice AND reason='completed' THEN
   UPDATE pv.room_operations SET last_completed=clock_timestamp(),completed=completed+1 WHERE singleton;
 ELSIF NOT is_practice AND reason IN ('provider_error','guest_error','guest_exit','protocol','database_error','deadline','shutdown','policy') THEN
   UPDATE pv.room_operations SET last_failure=clock_timestamp(),failed=failed+1 WHERE singleton;
 END IF;
END $$;

CREATE FUNCTION pv.observe_missed_room() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF EXISTS (SELECT FROM pv.requests WHERE id=OLD.request_id AND status='approved' AND cutoff<=clock_timestamp())
    AND (OLD.claim IS NULL OR NOT EXISTS (
      SELECT FROM pv.room_slots s JOIN pg_stat_activity a ON a.pid=s.backend AND a.backend_start=s.connected_at
      WHERE s.request_id=OLD.request_id AND s.capability=OLD.claim)) THEN
   INSERT INTO pv.pending_room_misses AS p VALUES(pg_backend_pid(),1,clock_timestamp())
     ON CONFLICT (backend) DO UPDATE SET missed=p.missed+1,latest=EXCLUDED.latest;
 END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER count_missed_room AFTER DELETE ON pv.room_jobs FOR EACH ROW EXECUTE FUNCTION pv.observe_missed_room();

CREATE FUNCTION pv.room_operator_health() RETURNS TABLE(worker_ready boolean, live_worker_ready boolean,
 queue_ready boolean,completion_ready boolean, completed bigint,failed bigint,missed bigint,turn_limit integer,reserved integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 WITH pending AS (SELECT coalesce(sum(missed),0)::bigint AS missed,max(latest) AS latest FROM pv.pending_room_misses)
 SELECT coalesce(o.last_worker>statement_timestamp()-interval '20 seconds',false),
   coalesce(o.last_live_worker>statement_timestamp()-interval '20 seconds',false),
   NOT EXISTS(SELECT FROM pv.room_jobs j JOIN pv.requests r ON r.id=j.request_id
      WHERE j.claim IS NULL AND r.status='approved' AND j.enqueued_at<statement_timestamp()-interval '15 seconds'),
   NOT (coalesce(o.last_failure>statement_timestamp()-interval '5 minutes' AND
     (o.last_completed IS NULL OR o.last_completed<o.last_failure),false)
     OR coalesce(greatest(o.last_missed,p.latest)>statement_timestamp()-interval '5 minutes',false)),
   o.completed,o.failed,o.missed+p.missed,b.daily_turn_limit,
   CASE WHEN b.usage_day=(statement_timestamp() AT TIME ZONE 'UTC')::date THEN b.reserved ELSE 0 END
 FROM pv.room_operations o CROSS JOIN pv.model_allowance b CROSS JOIN pending p
$$;
REVOKE ALL ON FUNCTION pv.wake_queue(),pv.next_decision_ms(),pv.reserve_model_turn(uuid,uuid),
 pv.beat_room(boolean),pv.observe_room_finish(uuid,uuid,text,boolean),pv.observe_missed_room(),pv.fold_room_misses(),pv.room_operator_health() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pv.next_decision_ms(),pv.fold_room_misses() TO pv_decision;
GRANT EXECUTE ON FUNCTION pv.reserve_model_turn(uuid,uuid),pv.beat_room(boolean),pv.observe_room_finish(uuid,uuid,text,boolean) TO pv_room;
GRANT EXECUTE ON FUNCTION pv.room_operator_health() TO pv_api;
