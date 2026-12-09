-- PostgreSQL 15+ canonical domain schema (initial migration).
-- Apply once to a fresh database. Provider-specific payloads stay in adapter tables.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE accounts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL CHECK (length(trim(name)) > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- One canonical account can have identifiers in several source systems.
CREATE TABLE account_external_refs (
    account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
    source text NOT NULL CHECK (length(trim(source)) > 0),
    external_id text NOT NULL CHECK (length(trim(external_id)) > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (source, external_id),
    UNIQUE (account_id, source, external_id)
);

CREATE TABLE orders (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
    source_system text NOT NULL CHECK (length(trim(source_system)) > 0),
    source_deal_id text NOT NULL CHECK (length(trim(source_deal_id)) > 0),
    status text NOT NULL DEFAULT 'RECEIVED'
        CHECK (status IN ('RECEIVED', 'VALIDATED', 'PROVISIONED', 'INVOICED', 'COMPLETED', 'NEEDS_ATTENTION', 'CANCELLED')),
    amount_minor bigint NOT NULL CHECK (amount_minor > 0),
    currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    terms_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(terms_snapshot) = 'object'),
    failed_step text,
    retry_count integer NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
    error_category text,
    diagnostic_ref text,
    correlation_id text NOT NULL CHECK (length(trim(correlation_id)) > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (source_system, source_deal_id),
    CHECK ((status = 'NEEDS_ATTENTION' AND failed_step IS NOT NULL AND error_category IS NOT NULL)
        OR status <> 'NEEDS_ATTENTION')
);

CREATE TABLE subscriptions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id uuid NOT NULL UNIQUE REFERENCES orders(id) ON DELETE RESTRICT,
    status text NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'ACTIVE', 'SUSPENDED', 'CANCELLED', 'FAILED')),
    entitlement_ref text UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (status <> 'ACTIVE' OR entitlement_ref IS NOT NULL)
);

CREATE TABLE invoices (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id uuid NOT NULL UNIQUE REFERENCES orders(id) ON DELETE RESTRICT,
    external_ref text UNIQUE,
    status text NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'CREATED', 'UNKNOWN_OUTCOME', 'PAID', 'VOID', 'FAILED')),
    amount_minor bigint NOT NULL CHECK (amount_minor > 0),
    currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    provider_key text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- The application role should have INSERT and SELECT only. No UPDATE/DELETE privilege
-- protects normal application flows; database owners can still alter the table.
CREATE TABLE audit_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    entity_type text NOT NULL CHECK (entity_type IN ('ACCOUNT', 'ORDER', 'SUBSCRIPTION', 'INVOICE')),
    entity_id uuid NOT NULL,
    action text NOT NULL CHECK (length(trim(action)) > 0),
    actor text NOT NULL CHECK (length(trim(actor)) > 0),
    reason text,
    occurred_at timestamptz NOT NULL DEFAULT now(),
    correlation_id text NOT NULL CHECK (length(trim(correlation_id)) > 0),
    details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object')
);
CREATE INDEX audit_events_entity_time_idx ON audit_events (entity_type, entity_id, occurred_at DESC);
CREATE INDEX orders_status_updated_idx ON orders (status, updated_at);

-- Application grants are intentionally expressed as a separate deployment step because
-- role names differ by environment. Example:
-- REVOKE UPDATE, DELETE, TRUNCATE ON audit_events FROM app_runtime;
-- GRANT SELECT, INSERT ON audit_events TO app_runtime;
