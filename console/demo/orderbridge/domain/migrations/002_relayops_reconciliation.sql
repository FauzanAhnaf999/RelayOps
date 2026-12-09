-- Durable operator reconciliation decisions for synthetic provider lookups.
-- Stable operation keys make repeated requests idempotent across restarts.
BEGIN;

CREATE TABLE IF NOT EXISTS invoice_reconciliations (
  operation_key text PRIMARY KEY CHECK (length(trim(operation_key)) BETWEEN 1 AND 200),
  order_id text NOT NULL REFERENCES orders(workflow_order_key) ON DELETE RESTRICT,
  reconciled_by text NOT NULL CHECK (length(trim(reconciled_by)) BETWEEN 1 AND 200),
  outcome text NOT NULL CHECK (outcome IN ('absent_in_synthetic_provider', 'invoice_found')),
  reconciled_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS invoice_reconciliations_order_idx
  ON invoice_reconciliations(order_id, reconciled_at DESC);

COMMIT;
