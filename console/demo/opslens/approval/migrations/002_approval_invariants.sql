BEGIN;

-- Defense in depth: keep the application audit append-only even if a runtime
-- role is accidentally granted UPDATE or DELETE on these tables.
CREATE OR REPLACE FUNCTION reject_retry_approval_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'retry approval audit is append-only'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER retry_approval_requests_append_only
BEFORE UPDATE OR DELETE ON retry_approval_requests
FOR EACH ROW EXECUTE FUNCTION reject_retry_approval_mutation();

CREATE TRIGGER retry_approval_status_events_append_only
BEFORE UPDATE OR DELETE ON retry_approval_status_events
FOR EACH ROW EXECUTE FUNCTION reject_retry_approval_mutation();

-- Recheck the state transition in PostgreSQL as well as in the TypeScript
-- store. A transaction-scoped advisory lock serializes concurrent event
-- appends without granting UPDATE on immutable parent rows.
CREATE OR REPLACE FUNCTION enforce_retry_approval_status_transition()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  current_status text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.request_id, 0));

  SELECT status INTO current_status
  FROM retry_approval_status_events
  WHERE request_id = NEW.request_id
  ORDER BY event_id DESC
  LIMIT 1;

  IF current_status IS NULL THEN
    IF NEW.status <> 'approved_pending' THEN
      RAISE EXCEPTION 'first approval status must be approved_pending'
        USING ERRCODE = '23514';
    END IF;
  ELSIF current_status = 'approved_pending' THEN
    IF NEW.status NOT IN ('submitted', 'submission_unknown') THEN
      RAISE EXCEPTION 'invalid retry approval status transition'
        USING ERRCODE = '23514';
    END IF;
  ELSIF current_status = 'submission_unknown' THEN
    IF NEW.status NOT IN ('submitted', 'submission_unknown') THEN
      RAISE EXCEPTION 'invalid retry approval status transition'
        USING ERRCODE = '23514';
    END IF;
  ELSE
    RAISE EXCEPTION 'submitted approval status is terminal'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER retry_approval_status_transition_guard
BEFORE INSERT ON retry_approval_status_events
FOR EACH ROW EXECUTE FUNCTION enforce_retry_approval_status_transition();

COMMIT;
