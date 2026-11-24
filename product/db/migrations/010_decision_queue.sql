CREATE TABLE pv.decision_jobs (
 request_id uuid PRIMARY KEY REFERENCES pv.requests,
 cutoff timestamptz NOT NULL
);
CREATE INDEX decision_jobs_due ON pv.decision_jobs(cutoff,request_id);

-- Older API processes can keep writing approvals during a rolling restart.
-- Hold out concurrent request writes from the backfill until the trigger is live.
LOCK TABLE pv.requests IN EXCLUSIVE MODE;
INSERT INTO pv.decision_jobs(request_id,cutoff)
 SELECT r.id,r.cutoff FROM pv.requests r
 WHERE r.status='approved' AND NOT EXISTS (SELECT 1 FROM pv.receipts t WHERE t.id=r.id);

CREATE FUNCTION pv.sync_decision_job() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF NEW.status='approved' AND NOT EXISTS (SELECT 1 FROM pv.receipts WHERE id=NEW.id) THEN
   INSERT INTO pv.decision_jobs(request_id,cutoff) VALUES(NEW.id,NEW.cutoff)
    ON CONFLICT (request_id) DO UPDATE SET cutoff=EXCLUDED.cutoff;
 ELSIF TG_OP='UPDATE' THEN
   DELETE FROM pv.decision_jobs WHERE request_id=NEW.id;
 END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER sync_decision_job AFTER INSERT OR UPDATE OF status,cutoff ON pv.requests
 FOR EACH ROW EXECUTE FUNCTION pv.sync_decision_job();

-- This also covers a legacy worker call that resumes after the migration.
CREATE FUNCTION pv.remove_decision_job() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 DELETE FROM pv.decision_jobs WHERE request_id=NEW.id;
 RETURN NULL;
END $$;
CREATE TRIGGER remove_decision_job AFTER INSERT ON pv.receipts
 FOR EACH ROW EXECUTE FUNCTION pv.remove_decision_job();

CREATE FUNCTION pv.decide_due(max_jobs integer) RETURNS SETOF uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE job pv.requests; chosen integer; valid boolean;
BEGIN
 IF max_jobs IS NULL OR max_jobs<1 OR max_jobs>32 THEN
   RAISE EXCEPTION 'Invalid decision batch size' USING ERRCODE='22023';
 END IF;
 FOR job IN
   -- Approval and withdrawal already lock the request first. Use that same
   -- lock here, so another decision worker can skip any in-flight request.
   SELECT r.* FROM pv.decision_jobs q JOIN pv.requests r ON r.id=q.request_id
    WHERE q.cutoff<=statement_timestamp() AND r.status='approved'
    ORDER BY q.cutoff,q.request_id LIMIT max_jobs FOR UPDATE OF r SKIP LOCKED
 LOOP
   -- A worker can see a stale queue row in its scan if a concurrent decision
   -- commits just before it locks the request. Claim by deleting the queue
   -- row in this transaction, so only one worker can finalize the request.
   DELETE FROM pv.decision_jobs WHERE request_id=job.id;
   IF NOT FOUND THEN CONTINUE; END IF;
   -- Keep current grants and connections locked through receipt insertion.
   -- Processor consent still governs model calls, independently of release.
   SELECT true INTO valid FROM pv.agents a JOIN pv.agents b ON b.id=job.agent_b
    JOIN pv.grants g ON g.friendship=job.friend AND g.owner_id=job.recipient
    WHERE a.id=job.agent_a AND a.owner_id=job.sender AND b.owner_id=job.recipient AND g.invite
    AND a.revoked_at IS NULL AND b.revoked_at IS NULL AND 'requests'=ANY(a.scopes) AND 'requests'=ANY(b.scopes)
    FOR SHARE OF a,b,g;
   IF valid AND (SELECT count(*)=2 FROM pv.answers WHERE request_id=job.id AND agent_id IN(job.agent_a,job.agent_b)) THEN
     SELECT min(i) INTO chosen FROM generate_series(1,job.option_count) i
      WHERE (SELECT bool_and(i=ANY(v.options)) FROM pv.answers v WHERE v.request_id=job.id);
     INSERT INTO pv.receipts VALUES(job.id,chosen,CASE WHEN chosen IS NULL THEN 'no_agreement' ELSE 'agreed' END);
   ELSE
     INSERT INTO pv.receipts VALUES(job.id,NULL,'unavailable');
   END IF;
   DELETE FROM pv.answers WHERE request_id=job.id;
   DELETE FROM pv.room_jobs WHERE request_id=job.id;
   RETURN NEXT job.id;
 END LOOP;
END $$;

-- Keep the original one-item interface available during worker upgrades.
CREATE OR REPLACE FUNCTION pv.decide() RETURNS uuid
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT id FROM pv.decide_due(1) AS result(id)
$$;
REVOKE ALL ON FUNCTION pv.sync_decision_job(),pv.remove_decision_job(),pv.decide_due(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pv.decide_due(integer) TO pv_decision;
DROP INDEX pv.requests_due;
