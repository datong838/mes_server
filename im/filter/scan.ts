import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export type Severity = 'critical' | 'high' | 'medium' | 'low';

export interface LexiconGroup {
  id: string;
  name: string;
  severity: Severity;
  action: string;
  terms: string[];
}

export interface Lexicon {
  version: number;
  groups: LexiconGroup[];
}

export interface ArchivedMessage {
  id: string;
  conversationId: string;
  senderId: string;
  text: string;
  createdAt: string;
}

export interface MessageSource {
  listMessages(query: { conversationId?: string; since?: string; limit?: number }): Promise<ArchivedMessage[]>;
}

export interface AlertSink {
  emit(alert: ScanAlert): Promise<void>;
}

export interface ScanAlert {
  messageId: string;
  conversationId: string;
  senderId: string;
  groupId: string;
  groupName: string;
  severity: Severity;
  action: string;
  matchedTerms: string[];
  excerpt: string;
  scannedAt: string;
}

export interface ScanQuery {
  conversationId?: string;
  since?: string;
  limit?: number;
}

export interface ScanResult {
  scanned: number;
  alerts: ScanAlert[];
}

export type ScanErrorCode = 'INVALID_QUERY' | 'LEXICON_INVALID' | 'SOURCE_FAILED' | 'SINK_FAILED';

export class ScanError extends Error {
  readonly code: ScanErrorCode;
  constructor(code: ScanErrorCode, message: string) {
    super(message);
    this.name = 'ScanError';
    this.code = code;
  }
}

export function isScanError<T>(v: T | ScanError): v is ScanError {
  return v instanceof ScanError;
}

const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 5000;
const EXCERPT_RADIUS = 20;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

function assertLexicon(raw: unknown): Lexicon {
  if (raw == null || typeof raw !== 'object') {
    throw new ScanError('LEXICON_INVALID', 'lexicon must be an object');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.version !== 'number') {
    throw new ScanError('LEXICON_INVALID', 'lexicon.version must be a number');
  }
  if (!Array.isArray(obj.groups) || obj.groups.length === 0) {
    throw new ScanError('LEXICON_INVALID', 'lexicon.groups must be a non-empty array');
  }
  const groups: LexiconGroup[] = [];
  for (const g of obj.groups) {
    if (g == null || typeof g !== 'object') {
      throw new ScanError('LEXICON_INVALID', 'lexicon group must be an object');
    }
    const go = g as Record<string, unknown>;
    if (!isNonEmptyString(go.id) || !isNonEmptyString(go.name)) {
      throw new ScanError('LEXICON_INVALID', 'lexicon group requires id and name');
    }
    if (!isNonEmptyString(go.severity)) {
      throw new ScanError('LEXICON_INVALID', `group ${go.id} requires severity`);
    }
    if (!isNonEmptyString(go.action)) {
      throw new ScanError('LEXICON_INVALID', `group ${go.id} requires action`);
    }
    if (!Array.isArray(go.terms) || go.terms.length === 0) {
      throw new ScanError('LEXICON_INVALID', `group ${go.id} requires non-empty terms`);
    }
    const terms: string[] = [];
    for (const t of go.terms) {
      if (!isNonEmptyString(t)) {
        throw new ScanError('LEXICON_INVALID', `group ${go.id} has invalid term`);
      }
      terms.push(t.toLowerCase());
    }
    groups.push({
      id: go.id,
      name: go.name,
      severity: go.severity as Severity,
      action: go.action,
      terms,
    });
  }
  return { version: obj.version, groups };
}

export function loadLexicon(path?: string): Lexicon {
  const resolved = path ?? join(dirname(fileURLToPath(import.meta.url)), 'lexicon.json');
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(resolved, 'utf8')) as unknown;
  } catch (err) {
    throw new ScanError('LEXICON_INVALID', `failed to read lexicon: ${(err as Error).message}`);
  }
  return assertLexicon(raw);
}

function validateQuery(query: ScanQuery): ScanQuery {
  if (query == null || typeof query !== 'object') {
    throw new ScanError('INVALID_QUERY', 'query must be an object');
  }
  if (query.conversationId !== undefined && !isNonEmptyString(query.conversationId)) {
    throw new ScanError('INVALID_QUERY', 'conversationId must be a non-empty string');
  }
  if (query.since !== undefined) {
    if (!isNonEmptyString(query.since) || Number.isNaN(Date.parse(query.since))) {
      throw new ScanError('INVALID_QUERY', 'since must be an ISO date string');
    }
  }
  if (query.limit !== undefined) {
    if (typeof query.limit !== 'number' || !Number.isInteger(query.limit) || query.limit <= 0 || query.limit > MAX_LIMIT) {
      throw new ScanError('INVALID_QUERY', `limit must be an integer in (0, ${MAX_LIMIT}]`);
    }
  }
  return {
    conversationId: query.conversationId,
    since: query.since,
    limit: query.limit ?? DEFAULT_LIMIT,
  };
}

function buildExcerpt(text: string, term: string): string {
  const lower = text.toLowerCase();
  const idx = lower.indexOf(term);
  if (idx < 0) {
    return text.slice(0, EXCERPT_RADIUS * 2);
  }
  const start = Math.max(0, idx - EXCERPT_RADIUS);
  const end = Math.min(text.length, idx + term.length + EXCERPT_RADIUS);
  return text.slice(start, end);
}

export function matchMessage(message: ArchivedMessage, lexicon: Lexicon): ScanAlert[] {
  const text = typeof message.text === 'string' ? message.text : '';
  const lower = text.toLowerCase();
  const alerts: ScanAlert[] = [];
  for (const group of lexicon.groups) {
    const matched: string[] = [];
    for (const term of group.terms) {
      if (lower.includes(term)) {
        matched.push(term);
      }
    }
    if (matched.length > 0) {
      alerts.push({
        messageId: message.id,
        conversationId: message.conversationId,
        senderId: message.senderId,
        groupId: group.id,
        groupName: group.name,
        severity: group.severity,
        action: group.action,
        matchedTerms: matched,
        excerpt: buildExcerpt(text, matched[0]),
        scannedAt: new Date().toISOString(),
      });
    }
  }
  return alerts;
}

export interface ScanDeps {
  source: MessageSource;
  sink: AlertSink;
  lexicon?: Lexicon;
  now?: () => Date;
}

export async function scanArchivedMessages(deps: ScanDeps, query: ScanQuery): Promise<ScanResult> {
  const safeQuery = validateQuery(query);
  const lexicon = deps.lexicon ?? loadLexicon();

  let messages: ArchivedMessage[];
  try {
    messages = await deps.source.listMessages(safeQuery);
  } catch (err) {
    throw new ScanError('SOURCE_FAILED', `failed to load archived messages: ${(err as Error).message}`);
  }
  if (!Array.isArray(messages)) {
    throw new ScanError('SOURCE_FAILED', 'message source returned non-array');
  }

  const alerts: ScanAlert[] = [];
  for (const message of messages) {
    if (message == null || typeof message !== 'object') {
      continue;
    }
    const found = matchMessage(message, lexicon);
    for (const alert of found) {
      alerts.push(alert);
      try {
        await deps.sink.emit(alert);
      } catch (err) {
        throw new ScanError('SINK_FAILED', `failed to emit alert: ${(err as Error).message}`);
      }
    }
  }

  return { scanned: messages.length, alerts };
}
