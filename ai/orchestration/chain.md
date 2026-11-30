# T-I3-orchestration — Knowledge QA Chain

## Purpose

Orchestrates the end-to-end knowledge-QA flow for module `TNET` (domain `ai`).
It validates the inbound request, delegates retrieval to the T-I2 retriever,
composes an answer with citations, and returns a receipt.

## Chain

```
client
  -> POST /api/ai.orchestration (OrchestrationRequest)
     -> validateRequest()          # schemaVersion / idempotencyKey / query / scope / topK / tool
     -> idempotency lookup         # keyed by idempotencyKey
     -> retrieve(query, scope)     # T-I2-retrieval: retriever.ts
     -> slice(topK) + composeAnswer()
     -> OrchestrationResponse { receiptId, schemaVersion, answer, citations, idempotentReplay }
```

## Upstream contracts

| Dependency | Contract |
| --- | --- |
| T-I2-retrieval | `retrieve(query, scope) -> Citation[]`; `tool_whitelist.json` is the single source of truth for allowed tools |
| T-master.uom.createDraft | `POST /api/master.uom.createDraft` requires `schemaVersion` + `idempotencyKey`, returns `receiptId` |
| T-S2-contracts | `cloud/contracts/schemas/INDEX.json` maps `api_id -> schema path`; `schemas.sha256` fingerprint; schemas are frozen / read-only |

## Error codes

| Code | HTTP | Meaning |
| --- | --- | --- |
| `INVALID_ARGUMENT` | 400 | Missing/invalid field (schemaVersion, idempotencyKey, query, scope, topK, tool) |
| `UNSUPPORTED_SCHEMA_VERSION` | 400 | `schemaVersion` not in supported set |
| `TOOL_NOT_ALLOWED` | 400 | `tool` not present in `tool_whitelist.json` |
| `RETRIEVAL_FAILED` | 502 | Retriever threw or returned a non-array |

## Idempotency

Requests are keyed by `idempotencyKey`. A repeated key returns the stored
response with `idempotentReplay: true` and the original `receiptId`; the
retriever is not invoked again.

## Validation rules

- `schemaVersion`: required, must be in `supportedSchemaVersions` (default `1.0.0`).
- `idempotencyKey`: required, non-empty.
- `query`: required, trimmed, max 2000 chars.
- `scope`: one of `knowledge` | `master` | `all` (default `knowledge`).
- `topK`: integer in `[1, 20]` (default `5`).
- `tool`: optional; if present must be in the whitelist.
