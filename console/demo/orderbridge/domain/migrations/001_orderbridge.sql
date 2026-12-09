-- OrderBridge initial migration. PostgreSQL 15+; run once through a migration runner.
-- This database belongs to OrderBridge and consumes events from AegisRev Intake.
BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE account_external_refs (
  source text NOT NULL CHECK (length(trim(source)) BETWEEN 1 AND 80),
  external_id text NOT NULL CHECK (length(trim(external_id)) BETWEEN 1 AND 200),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source, external_id)
);

-- Consumer idempotency is separate from provider webhook idempotency in Pillar 1.
CREATE TABLE consumed_events (
  source text NOT NULL,
  event_id text NOT NULL,
  payload_fingerprint char(64) NOT NULL CHECK (payload_fingerprint ~ '^[0-9a-f]{64}$'),
  order_id uuid,
  consumed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source, event_id)
);

CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_order_key text NOT NULL UNIQUE CHECK (length(trim(workflow_order_key)) BETWEEN 1 AND 200),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  source_system text NOT NULL CHECK (length(trim(source_system)) BETWEEN 1 AND 80),
  source_deal_id text NOT NULL CHECK (length(trim(source_deal_id)) BETWEEN 1 AND 200),
  source_event_id text NOT NULL CHECK (length(trim(source_event_id)) BETWEEN 1 AND 200),
  status text NOT NULL DEFAULT 'RECEIVED'
    CHECK (status IN ('RECEIVED','VALIDATED','PROVISIONED','INVOICED','COMPLETED','NEEDS_ATTENTION','CANCELLED')),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  terms_snapshot jsonb NOT NULL CHECK (jsonb_typeof(terms_snapshot) = 'object'),
  failed_step text CHECK (failed_step IS NULL OR failed_step IN ('validate','provision','invoice','notify')),
  retry_count integer NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  error_category text,
  diagnostic_ref text,
  correlation_id text NOT NULL CHECK (length(trim(correlation_id)) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_system, source_deal_id),
  CHECK ((status = 'NEEDS_ATTENTION' AND failed_step IS NOT NULL AND error_category IS NOT NULL)
      OR status <> 'NEEDS_ATTENTION')
);

ALTER TABLE consumed_events ADD CONSTRAINT consumed_events_order_fk
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE RESTRICT;
CREATE INDEX orders_status_updated_idx ON orders(status, updated_at);

CREATE TABLE workflow_steps (
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  step text NOT NULL CHECK (step IN ('validate','provision','invoice','notify')),
  operation_key text NOT NULL UNIQUE,
  status text NOT NULL CHECK (status IN ('STARTED','SUCCEEDED','FAILED','UNKNOWN_OUTCOME')),
  result_reference text,
  result jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(result) = 'object'),
  error_category text,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  started_at timestamptz,
  completed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, step),
  CHECK ((status = 'SUCCEEDED' AND completed_at IS NOT NULL)
      OR status <> 'SUCCEEDED')
);

CREATE TABLE subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL UNIQUE REFERENCES orders(id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING','ACTIVE','SUSPENDED','CANCELLED','FAILED')),
  entitlement_ref text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'ACTIVE' OR entitlement_ref IS NOT NULL)
);

CREATE TABLE invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL UNIQUE REFERENCES orders(id) ON DELETE RESTRICT,
  external_ref text UNIQUE,
  provider_key text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING','CREATED','UNKNOWN_OUTCOME','PAID','VOID','FAILED')),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type text NOT NULL CHECK (entity_type IN ('ACCOUNT','ORDER','SUBSCRIPTION','INVOICE')),
  entity_id uuid NOT NULL,
  action text NOT NULL CHECK (length(trim(action)) BETWEEN 1 AND 120),
  actor text NOT NULL CHECK (length(trim(actor)) BETWEEN 1 AND 200),
  reason text,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  correlation_id text NOT NULL CHECK (length(trim(correlation_id)) BETWEEN 1 AND 200),
  details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object')
);
CREATE INDEX audit_events_entity_time_idx ON audit_events(entity_type, entity_id, occurred_at DESC);

CREATE TABLE retry_requests (
  request_id uuid PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  requested_by text NOT NULL,
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 1000),
  requested_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL CHECK (status IN ('ACCEPTED','REJECTED','COMPLETED')),
  correlation_id text NOT NULL
);

-- Installations should create an app_runtime role and grant only required privileges.
-- audit_events should receive SELECT, INSERT only; table ownership belongs to migrations.
COMMIT;
