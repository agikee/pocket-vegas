-- After stopping API admission, wait for any in-flight request transaction.
-- Run on schema 034 with psql -XAtq -v ON_ERROR_STOP=1. Zero permits the
-- shortlist part of a binary rollback. Keep the database at schema 034.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE pv.requests IN SHARE MODE;
SELECT count(*)
FROM pv.shared_shortlists AS s
JOIN pv.requests AS r ON r.id = s.request_id
LEFT JOIN pv.receipts AS t ON t.id = r.id
WHERE (r.status = 'pending' AND r.expires_at > clock_timestamp())
   OR (r.status = 'approved' AND (t.id IS NULL OR r.release_at > clock_timestamp()));
COMMIT;
