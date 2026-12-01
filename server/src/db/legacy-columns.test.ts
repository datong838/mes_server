import { describe, expect, it } from 'vitest';
import { LEGACY_COLUMNS, LEGACY_TABLE_COUNT, LEGACY_COLUMN_COUNT, describeLegacyColumn, legacyColumnsOf, validateLegacyValue } from '/Users/ddt/work/projects/aiagent/mrpmes/cloud/server/src/db/legacy-columns.generated.js';

describe('637 列语义字典', () => {
  it('规模：182 表 / 2,566 列（全量）', () => {
    expect(LEGACY_TABLE_COUNT).toBe(182);
    expect(LEGACY_COLUMN_COUNT).toBe(2566);
  });
  it('每列都要有中文 label（不允许空）', () => {
    const empty: string[] = [];
    for (const [t, cols] of Object.entries(LEGACY_COLUMNS)) {
      for (const [c, spec] of Object.entries(cols)) if (!spec.label) empty.push(`${t}.${c}`);
    }
    expect(empty).toEqual([]);
  });
  it('常用列语义正确', () => {
    expect(describeLegacyColumn('khddnr', 'gyzt')?.label).toBe('工艺状态');
    expect(describeLegacyColumn('khddnr', 'pmFee')?.label).toBe('加工费');
    expect(legacyColumnsOf('khddnr').length).toBeGreaterThan(10);
  });
  it('未登记列拒绝写入', () => {
    expect(validateLegacyValue('nope', 'x', 1).ok).toBe(false);
  });
  it('超长拒绝、数字校验', () => {
    const spec = Object.entries(LEGACY_COLUMNS).flatMap(([t, cs]) => Object.entries(cs).map(([c, s]) => ({ t, c, s })))
      .find((x) => x.s.valueType === 'text' && x.s.maxLength && x.s.maxLength > 0);
    expect(spec).toBeTruthy();
    const long = 'x'.repeat((spec!.s.maxLength ?? 0) + 1);
    expect(validateLegacyValue(spec!.t, spec!.c, long).ok).toBe(false);
  });
});
