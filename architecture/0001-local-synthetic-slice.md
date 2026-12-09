# ADR 0001: Build a local synthetic vertical slice first

**Status:** Accepted for portfolio prototype
**Date:** 2026-12-04

## Context

The target role values cross-system ownership, clear contracts, recoverable workflows and visible operations. A broad cloud platform with several real enterprise integrations would be slow to build and would require accounts, credentials and business-specific behavior that this portfolio does not have.

## Decision

Start with a local synthetic order-to-cash path: mock CRM webhook → canonical order → provisioning mock → accounting mock → operator incident and recovery. Use TypeScript modules and PostgreSQL schemas as explicit boundaries. Keep AI advisory and MCP read-only until the non-AI flow and human authorization rules are clear. Label proposed cloud and third-party integrations as future work.

## Consequences

A reviewer can inspect business rules and failure handling without credentials or cloud access. The tradeoff is that in-memory workflow stores and mock adapters do not prove production durability, vendor compatibility, cloud operation or real-world performance. A later increment must wire persistence, provider contracts, CI and deployment before making those claims.
