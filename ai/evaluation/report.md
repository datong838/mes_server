# I4.evaluation — Evaluation Report

- **API**: `I4.evaluation`
- **Module**: `TNET`
- **Domain**: `ai`
- **Status**: implemented

## Purpose

This evaluation suite exercises the orchestration layer exposed by
`T-I3-orchestration` (`orchestrator.ts` → `runScenario(name) -> Trace`) and
asserts on the shape of the produced `Trace` (`step` / `citation` / `receipt`).

It is a smoke-level gate: it verifies that each scenario produces a
well-formed trace with the expected minimum number of steps, citations when
required, and a receipt.

## Deliverables

| File | Description |
| --- | --- |
| `cases/smoke.json` | Declarative smoke cases (id, scenario name, input, expectations). |
| `eval.py` | Stdlib-only harness: loads cases, invokes the orchestrator, asserts, emits a report. |
| `report.md` | This document. |

## Case coverage

| Case id | Scenario | min_steps | citation | receipt |
| --- | --- | --- | --- | --- |
| `smoke-basic-answer` | `basic-answer` | 1 | no | yes |
| `smoke-cited-answer` | `cited-answer` | 1 | yes | yes |
| `smoke-multi-step` | `multi-step` | 2 | no | yes |

## How to run

```bash
# human-readable output
python3 cloud/ai/evaluation/eval.py

# machine-readable JSON
python3 cloud/ai/evaluation/eval.py --json
```

The harness resolves the orchestrator entrypoint from the
`ORCHESTRATOR_ENTRY` environment variable, defaulting to
`cloud/ai/orchestration/orchestrator.js`. It invokes `node <entry> <scenario>`
and parses the JSON trace from stdout.

## Exit codes

- `0` — all cases passed.
- `1` — at least one case failed.
- `2` — harness error (missing/invalid cases file, orchestrator failure).

## Contract alignment

- The evaluation request/response schema is owned by `T-S2-contracts`
  (`cloud/contracts/schemas/INDEX.json`, `schemas.sha256`). This suite treats
  those schemas as frozen and read-only; it does not modify them.
- The `Trace` shape (`step` / `citation` / `receipt`) follows the
  `T-I3-orchestration` interface contract.

## High-speed acceptance

```bash
set -e; test -s "./cloud/ai/evaluation/cases/smoke.json" \
  && test -s "./cloud/ai/evaluation/eval.py" \
  && test -s "./cloud/ai/evaluation/report.md" \
  && echo "VERIFY-PASS: all deliverables present"
```

## Notes

- The harness is dependency-free (Python stdlib only) so it runs in the
  acceptance pipeline without extra installs.
- `evaluate_case` accepts an injectable runner, enabling deterministic unit
  testing without spawning Node.js.
- Duplicate case ids are rejected at load time to keep reports unambiguous.
