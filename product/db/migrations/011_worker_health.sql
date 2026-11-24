ALTER TABLE pv.requests ADD COLUMN withdrawn_by uuid REFERENCES pv.owners,
 ADD COLUMN withdrawing_agent uuid REFERENCES pv.agents;
CREATE INDEX answers_by_agent ON pv.answers(agent_id,request_id);

CREATE TABLE pv.decision_heartbeat (
 singleton boolean PRIMARY KEY CHECK(singleton),
 seen_at timestamptz NOT NULL
);
CREATE FUNCTION pv.beat() RETURNS void LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
 INSERT INTO pv.decision_heartbeat VALUES(true,clock_timestamp())
 ON CONFLICT(singleton) DO UPDATE SET seen_at=EXCLUDED.seen_at
$$;
CREATE FUNCTION pv.decision_health() RETURNS TABLE(heartbeat_age_s double precision,oldest_due_s double precision)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT extract(epoch FROM statement_timestamp()-(SELECT seen_at FROM pv.decision_heartbeat))::double precision,
 greatest(0,extract(epoch FROM statement_timestamp()-(SELECT min(cutoff) FROM pv.decision_jobs)))::double precision
$$;
CREATE FUNCTION pv.receipts_ready() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT coalesce(heartbeat_age_s<15 AND oldest_due_s<5,false) FROM pv.decision_health()
$$;
-- Called after the batch commit. Return only elapsed time for committed decisions.
CREATE FUNCTION pv.batch_lag_ms(ids uuid[]) RETURNS double precision LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT greatest(0,1000*extract(epoch FROM statement_timestamp()-min(r.release_at)))::double precision
 FROM pv.requests r JOIN pv.receipts t ON t.id=r.id WHERE r.id=ANY(ids)
$$;
REVOKE ALL ON FUNCTION pv.beat(),pv.decision_health(),pv.receipts_ready(),pv.batch_lag_ms(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pv.receipts_ready() TO pv_api;
GRANT EXECUTE ON FUNCTION pv.beat(),pv.decision_health(),pv.batch_lag_ms(uuid[]) TO pv_decision;
