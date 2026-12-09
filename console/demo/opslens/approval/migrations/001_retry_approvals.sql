BEGIN;

CREATE TABLE IF NOT EXISTS retry_approval_requests (
  request_id varchar(128) PRIMARY KEY CHECK (length(trim(request_id)) > 0),
  incident_id varchar(128) NOT NULL CHECK (length(trim(incident_id)) > 0),
  operation_key varchar(256) NOT NULL CHECK (length(trim(operation_key)) > 0),
  action text NOT NULL CHECK (action = 'retry_approved'),
  actor_id varchar(128) NOT NULL CHECK (length(trim(actor_id)) > 0),
  actor_kind text NOT NULL CHECK (actor_kind = 'human'),
  reason varchar(1000) NOT NULL CHECK (length(trim(reason)) > 0),
  proposal_source text NOT NULL CHECK (proposal_source IN ('ai','human')),
  proposal_author_id varchar(128) NOT NULL CHECK (length(trim(proposal_author_id)) > 0),
  approved_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS retry_approval_status_events (
  event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id varchar(128) NOT NULL REFERENCES retry_approval_requests(request_id) ON DELETE RESTRICT,
  status text NOT NULL CHECK (status IN ('approved_pending','submitted','submission_unknown')),
  occurred_at timestamptz NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object')
);

CREATE INDEX IF NOT EXISTS retry_approval_events_latest_idx
  ON retry_approval_status_events(request_id, event_id DESC);
CREATE INDEX IF NOT EXISTS retry_approval_incident_idx
  ON retry_approval_requests(incident_id, approved_at DESC);

COMMIT;
