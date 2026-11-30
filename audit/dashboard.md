# Z3 Observability Dashboard — Audit Ledger (A-OBS)

> Scope: `cloud/audit/**` (domain: agent). Companion to `ledger.ts` / `replay.ts`
> produced by T-Z3-audit-ledger. Every processed task writes one ledger record
> carrying service / rule / template versions and the outcome, keyed by task id
> so it can be replayed.

## 1. Purpose

This dashboard is the single pane of glass for the audit ledger pipeline. It
answers three questions at a glance:

1. **Is the ledger healthy?** — are records being written for every task?
2. **Is replay working?** — can any task id be replayed to the same result?
3. **Are versions drifting?** — did a service / rule / template version change
   without a corresponding release note?

## 2. Data source

All panels read from the ledger records emitted by `cloud/audit/ledger.ts`.
Each record has the following shape (frozen by the upstream contract):

| Field            | Type     | Description                                              |
|------------------|----------|----------------------------------------------------------|
| `taskId`         | string   | Primary key; the replay handle.                          |
| `service`        | string   | Service name that handled the task.                      |
| `serviceVersion` | string   | Semver of the service build.                             |
| `ruleVersion`    | string   | Version of the rule set applied.                         |
| `templateVersion`| string   | Version of the template used for rendering.              |
| `result`         | enum     | `ok` \| `error` \| `skipped`.                            |
| `errorCode`      | string?  | Present only when `result = error`.                      |
| `durationMs`     | number   | Wall-clock processing time.                              |
| `recordedAt`     | ISO-8601 | Timestamp of the ledger write.                           |

## 3. Panels

### 3.1 Ledger write rate (per service)

- **Metric:** `audit_ledger_records_total{service,result}`
- **Query:** `sum by (service, result) (rate(audit_ledger_records_total[5m]))`
- **Healthy:** non-zero for every active service; `result="error"` share < 1%.

### 3.2 Missing-record detector

- **Metric:** `audit_tasks_processed_total` vs `audit_ledger_records_total`
- **Query:** `sum(rate(audit_tasks_processed_total[5m])) - sum(rate(audit_ledger_records_total[5m]))`
- **Healthy:** difference stays at 0 (every processed task has a ledger row).

### 3.3 Replay success rate

- **Metric:** `audit_replay_total{outcome}`
- **Query:** `sum(rate(audit_replay_total{outcome="match"}[15m])) / sum(rate(audit_replay_total[15m]))`
- **Healthy:** >= 0.999. A mismatch means the ledger is not deterministic for
  that task id and must be investigated with `replay.ts`.

### 3.4 Version drift

- **Metric:** `audit_ledger_version_info{service,service_version,rule_version,template_version}`
- **Query:** `count by (service) (count by (service, rule_version, template_version) (audit_ledger_version_info))`
- **Healthy:** exactly 1 distinct `(rule_version, template_version)` pair per
  service at any time. More than 1 indicates a rolling deploy or an unrecorded
  version bump.

### 3.5 Processing latency

- **Metric:** `audit_ledger_duration_ms_bucket`
- **Query:** `histogram_quantile(0.95, sum by (le, service) (rate(audit_ledger_duration_ms_bucket[5m])))`
- **Healthy:** p95 < 500 ms per service.

## 4. SLOs

| SLO                          | Target   | Window |
|------------------------------|----------|--------|
| Ledger coverage              | 100%     | 1h     |
| Replay match rate            | >= 99.9% | 24h    |
| Ledger write availability    | >= 99.95%| 30d    |
| p95 processing latency       | < 500 ms | 1h     |

## 5. Runbook links

- Replay a task: `pnpm --filter @mes/audit exec tsx cloud/audit/replay.ts <taskId>`
- Inspect a record: query the ledger store by `taskId`.
- Version drift: compare `audit_ledger_version_info` against the release manifest.

## 6. Ownership

- Domain: `agent`
- Module: `A-OBS`
- On-call: audit-ledger rotation
