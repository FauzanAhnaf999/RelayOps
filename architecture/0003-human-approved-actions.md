# ADR 0003: Human approval for operational writes

**Status:** Accepted for design
**Date:** 2026-12-04

## Context

Incident summaries can contain incomplete or hostile text, and an AI suggestion may be wrong. Retrying provisioning or accounting can have business consequences.

## Decision

Triage returns a constrained suggestion with evidence references or abstains. MCP tools are read-only. A write request must pass through an application service that authenticates an operator, checks authorization and current workflow eligibility, records explicit approval, and writes an audit event. Model output cannot satisfy the approval requirement.

## Consequences

The operator remains accountable for consequential actions and the decision can be reviewed. The current approval module is a local boundary/interface, not a complete identity system or production authorization configuration. Production deployment must supply authenticated identity, role policy, durable audit storage and replay protection.
