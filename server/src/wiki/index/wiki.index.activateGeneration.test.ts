import { describe, expect, it } from 'vitest';
import {
  activateGenerationHandler,
  createInMemoryGenerationRepo,
  isWikiHandlerError,
  validateActivateGenerationRequest,
  type ActivateGenerationDeps,
  type WikiGenerationRecord,
} from './wiki.index.activateGeneration.handler.js';

const FIXED_NOW = new Date('2024-01-01T00:00:00.000Z');

function makeDeps(seed: readonly WikiGenerationRecord[]): ActivateGenerationDeps {
  return {
    repo: createInMemoryGenerationRepo(seed),
    now: () => FIXED_NOW,
  };
}

function seedRecords(): WikiGenerationRecord[] {
  return [
    {
      generationId: 'gen-1',
      wikiId: 'wiki-1',
      status: 'active',
      activatedAt: '2023-12-01T00:00:00.000Z',
      updatedAt: '2023-12-01T00:00:00.000Z',
    },
    {
      generationId: 'gen-2',
      wikiId: 'wiki-1',
      status: 'draft',
      activatedAt: null,
      updatedAt: '2023-12-02T00:00:00.000Z',
    },
    {
      generationId: 'gen-3',
      wikiId: 'wiki-1',
      status: 'archived',
      activatedAt: '2023-11-01T00:00:00.000Z',
      updatedAt: '2023-11-15T00:00:00.000Z',
    },
  ];
}

describe('wiki.index.activateGeneration', () => {
  it('activates a draft generation and archives the previous active one', async () => {
    const deps = makeDeps(seedRecords());
    const result = await activateGenerationHandler(
      { wikiId: 'wiki-1', generationId: 'gen-2' },
      deps,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.status).toBe('active');
    expect(result.value.generationId).toBe('gen-2');
    expect(result.value.previousActiveGenerationId).toBe('gen-1');
    expect(result.value.idempotent).toBe(false);
    expect(result.value.activatedAt).toBe(FIXED_NOW.toISOString());

    const previous = await deps.repo.findById('wiki-1', 'gen-1');
    expect(previous?.status).toBe('archived');
    const active = await deps.repo.findActive('wiki-1');
    expect(active?.generationId).toBe('gen-2');
  });

  it('rejects invalid request payloads with INVALID_ARGUMENT', async () => {
    const deps = makeDeps(seedRecords());

    const missing = await activateGenerationHandler({ wikiId: 'wiki-1' }, deps);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await activateGenerationHandler('nope', deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }

    const badStatus = validateActivateGenerationRequest({
      wikiId: 'wiki-1',
      generationId: 'gen-2',
      expectedStatus: 'bogus',
    });
    expect(badStatus.ok).toBe(false);
    if (!badStatus.ok) {
      expect(badStatus.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent when the generation is already active', async () => {
    const deps = makeDeps(seedRecords());
    const first = await activateGenerationHandler(
      { wikiId: 'wiki-1', generationId: 'gen-2' },
      deps,
    );
    expect(first.ok).toBe(true);

    const second = await activateGenerationHandler(
      { wikiId: 'wiki-1', generationId: 'gen-2' },
      deps,
    );
    expect(second.ok).toBe(true);
    if (!second.ok) {
      return;
    }
    expect(second.value.idempotent).toBe(true);
    expect(second.value.generationId).toBe('gen-2');
    expect(second.value.previousActiveGenerationId).toBeNull();
  });

  it('returns NOT_FOUND for unknown generation and CONFLICT for archived', async () => {
    const deps = makeDeps(seedRecords());

    const missing = await activateGenerationHandler(
      { wikiId: 'wiki-1', generationId: 'gen-404' },
      deps,
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('NOT_FOUND');
      expect(isWikiHandlerError(missing.error)).toBe(true);
    }

    const archived = await activateGenerationHandler(
      { wikiId: 'wiki-1', generationId: 'gen-3' },
      deps,
    );
    expect(archived.ok).toBe(false);
    if (!archived.ok) {
      expect(archived.error.code).toBe('CONFLICT');
    }
  });
});
