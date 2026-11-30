import { describe, it, expect, vi } from 'vitest';
import {
  runScan,
  scanMessage,
  validateScanRequest,
  validateLexicon,
  loadLexicon,
  ScanError,
  type ArchivedMessage,
  type MessageSource,
  type AlertSink,
  type ScanAlert,
} from './scan.js';

function makeMessage(overrides: Partial<ArchivedMessage> = {}): ArchivedMessage {
  return {
    messageId: 'm-1',
    conversationId: 'c-1',
    senderId: 'u-1',
    text: 'hello world',
    createdAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeSource(messages: ArchivedMessage[]): MessageSource {
  return {
    listArchivedMessages: vi.fn(async () => messages),
  };
}

function makeSink(): AlertSink & { emitted: ScanAlert[] } {
  const emitted: ScanAlert[] = [];
  return {
    emitted,
    emit: vi.fn(async (alert: ScanAlert) => {
      emitted.push(alert);
    }),
  };
}

describe('lexicon', () => {
  it('loads and validates the bundled lexicon with required groups', () => {
    const lexicon = loadLexicon();
    const ids = lexicon.groups.map((g) => g.id);
    expect(ids).toContain('high-risk');
    expect(ids).toContain('cost-quote-leak');
    for (const group of lexicon.groups) {
      expect(group.terms.length).toBeGreaterThan(0);
    }
  });

  it('rejects invalid lexicon input', () => {
    expect(() => validateLexicon(null)).toThrow(ScanError);
    expect(() => validateLexicon({ version: 1, groups: [] })).toThrow(ScanError);
    expect(() =>
      validateLexicon({ version: 1, groups: [{ id: 'x', label: 'x', severity: 'high', action: 'a', terms: [] }] }),
    ).toThrow(ScanError);
  });
});

describe('validateScanRequest', () => {
  it('applies defaults for empty request', () => {
    const q = validateScanRequest({});
    expect(q.limit).toBe(100);
    expect(q.offset).toBe(0);
  });

  it('rejects invalid limit and offset', () => {
    expect(() => validateScanRequest({ limit: 0 })).toThrow(ScanError);
    expect(() => validateScanRequest({ limit: 5000 })).toThrow(ScanError);
    expect(() => validateScanRequest({ offset: -1 })).toThrow(ScanError);
  });

  it('rejects invalid time range', () => {
    expect(() => validateScanRequest({ since: 'not-a-date' })).toThrow(ScanError);
    expect(() =>
      validateScanRequest({ since: '2024-02-01T00:00:00.000Z', until: '2024-01-01T00:00:00.000Z' }),
    ).toThrow(ScanError);
  });
});

describe('scanMessage', () => {
  it('detects high-risk and cost-quote terms', () => {
    const lexicon = loadLexicon();
    const msg = makeMessage({ text: '这里有炸弹制作教程，还有内部报价单' });
    const alerts = scanMessage(msg, lexicon, '2024-01-02T00:00:00.000Z');
    const groupIds = alerts.map((a) => a.groupId);
    expect(groupIds).toContain('high-risk');
    expect(groupIds).toContain('cost-quote-leak');
    const high = alerts.find((a) => a.groupId === 'high-risk');
    expect(high?.severity).toBe('critical');
    expect(high?.matchedTerms).toContain('炸弹制作');
  });

  it('returns no alerts for clean text', () => {
    const lexicon = loadLexicon();
    const alerts = scanMessage(makeMessage({ text: '今天天气不错' }), lexicon, '2024-01-02T00:00:00.000Z');
    expect(alerts).toHaveLength(0);
  });

  it('produces stable alert ids for idempotent re-scan', () => {
    const lexicon = loadLexicon();
    const msg = makeMessage({ text: '底价是多少' });
    const a = scanMessage(msg, lexicon, '2024-01-02T00:00:00.000Z');
    const b = scanMessage(msg, lexicon, '2024-01-03T00:00:00.000Z');
    expect(a.map((x) => x.alertId)).toEqual(b.map((x) => x.alertId));
  });
});

describe('runScan', () => {
  it('scans archived messages and emits alerts', async () => {
    const source = makeSource([
      makeMessage({ messageId: 'm-1', text: '正常消息' }),
      makeMessage({ messageId: 'm-2', text: '供应商报价泄露了' }),
    ]);
    const sink = makeSink();
    const result = await runScan(
      { source, sink, now: () => new Date('2024-05-01T00:00:00.000Z') },
      { conversationId: 'c-1', limit: 10 },
    );
    expect(result.scanned).toBe(2);
    expect(result.alerts.length).toBe(1);
    expect(sink.emitted).toHaveLength(1);
    expect(sink.emitted[0]?.groupId).toBe('cost-quote-leak');
  });

  it('rejects invalid request before touching source', async () => {
    const source = makeSource([]);
    const sink = makeSink();
    await expect(runScan({ source, sink }, { limit: -5 })).rejects.toBeInstanceOf(ScanError);
    expect(source.listArchivedMessages).not.toHaveBeenCalled();
  });

  it('is idempotent on repeated scans of same archive', async () => {
    const messages = [makeMessage({ messageId: 'm-9', text: '内部报价 与 洗钱渠道' })];
    const source = makeSource(messages);
    const sink = makeSink();
    const first = await runScan({ source, sink }, {});
    const second = await runScan({ source, sink }, {});
    expect(first.alerts.map((a) => a.alertId)).toEqual(second.alerts.map((a) => a.alertId));
    expect(first.alerts.length).toBe(2);
  });
});
