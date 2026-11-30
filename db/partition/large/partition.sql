-- =============================================================================
-- T-G3-partition-large3 :: partition.large3   (module M-infra / domain partition)
-- Declarative RANGE partition DDL for the three large tables:
--   * labor_entry                    ~459,000 rows   work hours
--   * production_report / _line      ~307,000 rows   completion reports
--   * journal_line                   ~103,000 rows   invoice lines
--
-- DECLARATION ONLY: nothing in this file is executed. No DDL, no backfill,
-- no ATTACH of existing heaps. Execution, idempotent monthly creation and
-- boundary maintenance are owned by T-G3-partition-maintenance.
-- Route keys and the id scheme come from T-G3-partition-ready.
--
-- Partition key: created_at (timestamptz, always stored in UTC).
-- Bounds are UTC month boundaries
--   [YYYY-MM-01 00:00:00+00, next-month-01 00:00:00+00)
--
-- KEY PRINCIPLE (highest priority):
--   K1  PK and every UNIQUE constraint contain the full partition key (created_at).
--   K2  every partitioned table carries a composite index (tenant_id, created_at).
--   K3  every referencing table physically carries the routing values
--       (tenant_id and created_at) so joins stay partition-local.
--   K4  ids are globally unique over all time: they are issued by
--       infra.id_registry (identity registration), and the composite PK
--       (id, created_at) makes the guarantee verifiable inside each partition.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 0. Identity registry -- id registration, guarantees id uniqueness over time.
-- -----------------------------------------------------------------------------
CREATE TABLE infra.id_registry (
  entity     text        NOT NULL,
  id         bigint      NOT NULL,
  tenant_id  bigint      NOT NULL,
  issued_at  timestamptz NOT NULL,
  CONSTRAINT pk_id_registry PRIMARY KEY (id, entity)
);

-- -----------------------------------------------------------------------------
-- 1. labor_entry -- work hours, ~459,000 rows
-- -----------------------------------------------------------------------------
CREATE TABLE labor_entry (
  id            bigint       NOT NULL,
  tenant_id     bigint       NOT NULL,
  worker_id     bigint       NOT NULL,
  work_order_id bigint       NULL,
  work_date     date         NOT NULL,
  hours         numeric(8,2) NOT NULL,
  created_at    timestamptz  NOT NULL,
  CONSTRAINT ck_labor_entry_hours CHECK (hours >= 0 AND hours <= 24),
  CONSTRAINT ck_labor_entry_created_floor CHECK (created_at >= '2000-01-01 00:00:00+00'),
  CONSTRAINT pk_labor_entry PRIMARY KEY (id, created_at),
  CONSTRAINT uq_labor_entry_natural
    UNIQUE (tenant_id, worker_id, work_order_id, work_date, created_at)
) PARTITION BY RANGE (created_at);

-- K2: composite routing index (tenant_id, created_at)
CREATE INDEX idx_labor_entry_tenant_created
  ON labor_entry (tenant_id, created_at);
CREATE INDEX idx_labor_entry_worker_created
  ON labor_entry (tenant_id, worker_id, created_at);

CREATE TABLE labor_entry_p202401 PARTITION OF labor_entry
  FOR VALUES FROM ('2024-01-01 00:00:00+00') TO ('2024-02-01 00:00:00+00');
CREATE TABLE labor_entry_p202402 PARTITION OF labor_entry
  FOR VALUES FROM ('2024-02-01 00:00:00+00') TO ('2024-03-01 00:00:00+00');
CREATE TABLE labor_entry_p202403 PARTITION OF labor_entry
  FOR VALUES FROM ('2024-03-01 00:00:00+00') TO ('2024-04-01 00:00:00+00');

-- -----------------------------------------------------------------------------
-- 2. production_report -- completion report header, ~307,000 rows (with lines)
-- -----------------------------------------------------------------------------
CREATE TABLE production_report (
  id            bigint        NOT NULL,
  tenant_id     bigint        NOT NULL,
  work_order_id bigint        NOT NULL,
  report_no     text          NOT NULL,
  reported_qty  numeric(14,3) NOT NULL,
  created_at    timestamptz   NOT NULL,
  CONSTRAINT ck_production_report_qty CHECK (reported_qty >= 0),
  CONSTRAINT pk_production_report PRIMARY KEY (id, created_at),
  CONSTRAINT uq_production_report_no UNIQUE (tenant_id, report_no, created_at)
) PARTITION BY RANGE (created_at);

CREATE INDEX idx_production_report_tenant_created
  ON production_report (tenant_id, created_at);
CREATE INDEX idx_production_report_wo_created
  ON production_report (tenant_id, work_order_id, created_at);

CREATE TABLE production_report_p202401 PARTITION OF production_report
  FOR VALUES FROM ('2024-01-01 00:00:00+00') TO ('2024-02-01 00:00:00+00');
CREATE TABLE production_report_p202402 PARTITION OF production_report
  FOR VALUES FROM ('2024-02-01 00:00:00+00') TO ('2024-03-01 00:00:00+00');
CREATE TABLE production_report_p202403 PARTITION OF production_report
  FOR VALUES FROM ('2024-03-01 00:00:00+00') TO ('2024-04-01 00:00:00+00');

-- -----------------------------------------------------------------------------
-- 3. production_report_line -- completion report lines (part of the ~307,000)
--    K3: the FK carries the routing value created_at, so the reference resolves
--    inside the same monthly partition.
-- -----------------------------------------------------------------------------
CREATE TABLE production_report_line (
  id         bigint        NOT NULL,
  tenant_id  bigint        NOT NULL,
  report_id  bigint        NOT NULL,
  line_no    integer       NOT NULL,
  item_id    bigint        NOT NULL,
  qty        numeric(14,3) NOT NULL,
  created_at timestamptz   NOT NULL,
  CONSTRAINT ck_production_report_line_qty CHECK (qty >= 0),
  CONSTRAINT pk_production_report_line PRIMARY KEY (id, created_at),
  CONSTRAINT uq_production_report_line
    UNIQUE (tenant_id, report_id, line_no, created_at),
  CONSTRAINT fk_production_report_line_report
    FOREIGN KEY (report_id, created_at)
    REFERENCES production_report (id, created_at)
) PARTITION BY RANGE (created_at);

CREATE INDEX idx_production_report_line_tenant_created
  ON production_report_line (tenant_id, created_at);
CREATE INDEX idx_production_report_line_report_created
  ON production_report_line (tenant_id, report_id, created_at);

CREATE TABLE production_report_line_p202401 PARTITION OF production_report_line
  FOR VALUES FROM ('2024-01-01 00:00:00+00') TO ('2024-02-01 00:00:00+00');
CREATE TABLE production_report_line_p202402 PARTITION OF production_report_line
  FOR VALUES FROM ('2024-02-01 00:00:00+00') TO ('2024-03-01 00:00:00+00');
CREATE TABLE production_report_line_p202403 PARTITION OF production_report_line
  FOR VALUES FROM ('2024-03-01 00:00:00+00') TO ('2024-04-01 00:00:00+00');

-- -----------------------------------------------------------------------------
-- 4. journal -- invoice header (parent of journal_line, monthly aligned)
-- -----------------------------------------------------------------------------
CREATE TABLE journal (
  id         bigint      NOT NULL,
  tenant_id  bigint      NOT NULL,
  journal_no text        NOT NULL,
  created_at timestamptz NOT NULL,
  CONSTRAINT pk_journal PRIMARY KEY (id, created_at),
  CONSTRAINT uq_journal_no UNIQUE (tenant_id, journal_no, created_at)
) PARTITION BY RANGE (created_at);

CREATE INDEX idx_journal_tenant_created ON journal (tenant_id, created_at);

CREATE TABLE journal_p202401 PARTITION OF journal
  FOR VALUES FROM ('2024-01-01 00:00:00+00') TO ('2024-02-01 00:00:00+00');
CREATE TABLE journal_p202402 PARTITION OF journal
  FOR VALUES FROM ('2024-02-01 00:00:00+00') TO ('2024-03-01 00:00:00+00');
CREATE TABLE journal_p202403 PARTITION OF journal
  FOR VALUES FROM ('2024-03-01 00:00:00+00') TO ('2024-04-01 00:00:00+00');

-- -----------------------------------------------------------------------------
-- 5. journal_line -- invoice lines, ~103,000 rows
--    K3: FK carries created_at as routing value.
-- -----------------------------------------------------------------------------
CREATE TABLE journal_line (
  id         bigint        NOT NULL,
  tenant_id  bigint        NOT NULL,
  journal_id bigint        NOT NULL,
  line_no    integer       NOT NULL,
  invoice_no text          NOT NULL,
  amount     numeric(16,2) NOT NULL,
  created_at timestamptz   NOT NULL,
  CONSTRAINT pk_journal_line PRIMARY KEY (id, created_at),
  CONSTRAINT uq_journal_line_no UNIQUE (tenant_id, journal_id, line_no, created_at),
  CONSTRAINT fk_journal_line_journal
    FOREIGN KEY (journal_id, created_at)
    REFERENCES journal (id, created_at)
) PARTITION BY RANGE (created_at);

CREATE INDEX idx_journal_line_tenant_created
  ON journal_line (tenant_id, created_at);
CREATE INDEX idx_journal_line_journal_created
  ON journal_line (tenant_id, journal_id, created_at);

CREATE TABLE journal_line_p202401 PARTITION OF journal_line
  FOR VALUES FROM ('2024-01-01 00:00:00+00') TO ('2024-02-01 00:00:00+00');
CREATE TABLE journal_line_p202402 PARTITION OF journal_line
  FOR VALUES FROM ('2024-02-01 00:00:00+00') TO ('2024-03-01 00:00:00+00');
CREATE TABLE journal_line_p202403 PARTITION OF journal_line
  FOR VALUES FROM ('2024-03-01 00:00:00+00') TO ('2024-04-01 00:00:00+00');

-- -----------------------------------------------------------------------------
-- HANDOVER to T-G3-partition-maintenance
--   * The partitions above are only the seed set (2024-01 .. 2024-03).
--   * The maintainer must idempotently pre-create the next 3 UTC months ahead
--     of the boundary, using its own guarded CREATE TABLE IF NOT EXISTS form.
--   * No DEFAULT partition is declared on purpose: a default partition forces a
--     full scan on ATTACH and silently hides routing bugs.
--   * Existing heaps are converted by the maintainer (create partitioned, copy
--     month by month, ATTACH); this file only fixes the target structure.
-- -----------------------------------------------------------------------------
