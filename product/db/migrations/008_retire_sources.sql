-- Version 1 installations have immutable migration records. Fresh installations
-- go directly from identity and commands to the source-independent contract.
DO $$
DECLARE item text; fn regprocedure;
BEGIN
 IF to_regclass('pv.calendars') IS NOT NULL THEN
   CREATE SCHEMA pv_retired_v1;
   REVOKE ALL ON SCHEMA pv_retired_v1 FROM PUBLIC;
   FOR fn IN SELECT p.oid::regprocedure FROM pg_proc p
      WHERE p.pronamespace='pv'::regnamespace AND p.proname IN
        ('room_inputs','claim_room','finish_room','decide','claim_inputs','submit_inputs','reap','agent_deliveries',
         'ack_delivery','owner_receipts','released_receipts','released_receipt') LOOP
     EXECUTE format('DROP FUNCTION %s',fn);
   END LOOP;
   FOREACH item IN ARRAY ARRAY['calendars','delivery_ack','receipts','room_jobs','input_jobs','availability','requests'] LOOP
     IF to_regclass('pv.'||item) IS NOT NULL THEN
       EXECUTE format('ALTER TABLE pv.%I SET SCHEMA pv_retired_v1',item);
     END IF;
   END LOOP;
   REVOKE ALL ON ALL TABLES IN SCHEMA pv_retired_v1 FROM PUBLIC,pv_api,pv_room,pv_decision;
   IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='pv_collector') THEN
     REVOKE ALL ON SCHEMA pv FROM pv_collector;
     REVOKE ALL ON ALL TABLES IN SCHEMA pv_retired_v1 FROM pv_collector;
   END IF;
 END IF;
 IF EXISTS(SELECT 1 FROM pv.commands) THEN
   CREATE SCHEMA IF NOT EXISTS pv_retired_v1;
   REVOKE ALL ON SCHEMA pv_retired_v1 FROM PUBLIC;
   CREATE TABLE pv_retired_v1.commands AS SELECT * FROM pv.commands;
   DELETE FROM pv.commands;
 END IF;
 -- A narrow authorization from an earlier version cannot authorize general requests.
 UPDATE pv.grants SET invite=false,revision=revision+1;
 UPDATE pv.agents SET scopes=ARRAY(SELECT s FROM unnest(scopes) s WHERE s IN('friends','receipts')),
   access_fields='{}', access_friend=NULL, revision=revision+1;
END $$;
ALTER TABLE pv.grants DROP COLUMN availability, DROP COLUMN titles;
