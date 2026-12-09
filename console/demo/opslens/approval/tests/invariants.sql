-- Run only against a disposable test database after migrations 001 and 002.
-- This verifies append-only enforcement and legal approval status transitions
-- at the database boundary, independent of PostgresApprovalStore.
DO $$
DECLARE
  test_request_id text := 'opslens_guard_' || md5(random()::text || clock_timestamp()::text);
BEGIN
  INSERT INTO retry_approval_requests (
    request_id, incident_id, operation_key, action, actor_id, actor_kind,
    reason, proposal_source, proposal_author_id, approved_at
  ) VALUES (
    test_request_id, 'inc_guard_test', 'invoice:guard-test:v1', 'retry_approved',
    'operator_guard_test', 'human', 'verified database guards', 'human',
    'operator_guard_test', now()
  );

  INSERT INTO retry_approval_status_events(request_id, status, occurred_at)
  VALUES (test_request_id, 'approved_pending', now());
  INSERT INTO retry_approval_status_events(request_id, status, occurred_at)
  VALUES (test_request_id, 'submission_unknown', now());
  INSERT INTO retry_approval_status_events(request_id, status, occurred_at)
  VALUES (test_request_id, 'submitted', now());

  BEGIN
    UPDATE retry_approval_requests SET reason = 'mutated' WHERE request_id = test_request_id;
    RAISE EXCEPTION 'approval audit UPDATE unexpectedly succeeded';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;

  BEGIN
    DELETE FROM retry_approval_status_events WHERE request_id = test_request_id;
    RAISE EXCEPTION 'approval status DELETE unexpectedly succeeded';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;

  BEGIN
    INSERT INTO retry_approval_status_events(request_id, status, occurred_at)
    VALUES (test_request_id, 'approved_pending', now());
    RAISE EXCEPTION 'terminal status regression unexpectedly succeeded';
  EXCEPTION WHEN SQLSTATE '23514' THEN NULL;
  END;
END;
$$;
