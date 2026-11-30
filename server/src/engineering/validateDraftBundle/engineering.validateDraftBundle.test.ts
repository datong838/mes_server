import { describe, expect, it } from 'vitest';
import {
  InMemoryDraftBundleRepo,
  createValidateDraftBundleHandler,
  type ValidateDraftBundleRequest,
} from './engineering.validateDraftBundle.handler.js';

function baseRequest(overrides: Partial<ValidateDraftBundleRequest> = {}): ValidateDraftBundleRequest {
  return {
    bundleId: 'bundle-001',
    projectId: 'proj-001',
    files: [
      { path: 'src/index.ts', content: 'export const a = 1;\n' },
      { path: 'src/util.ts', content: 'export const b = 2;\n' },
    ],
    expectedSchemaVersion: '1.0.0',
    ...overrides,
  };
}

describe('engineering.validateDraftBundle', () => {
  it('validates a well-formed bundle (normal path)', () => {
    const handler = createValidateDraftBundleHandler(new InMemoryDraftBundleRepo());
    const result = handler(baseRequest());
    expect(result.ok).toBe(true);
    expect(result.data?.valid).toBe(true);
    expect(result.data?.fileCount).toBe(2);
    expect(result.data?.issues).toHaveLength(0);
    expect(result.data?.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(result.data?.idempotentReplay).toBe(false);
  });

  it('rejects invalid arguments', () => {
    const handler = createValidateDraftBundleHandler(new InMemoryDraftBundleRepo());

    const missingBundle = handler({ projectId: 'p', files: [{ path: 'a.ts', content: 'x' }] });
    expect(missingBundle.ok).toBe(false);
    expect(missingBundle.code).toBe('INVALID_ARGUMENT');

    const emptyFiles = handler(baseRequest({ files: [] }));
    expect(emptyFiles.ok).toBe(false);
    expect(emptyFiles.code).toBe('INVALID_ARGUMENT');

    const badPath = handler(
      baseRequest({ files: [{ path: '../escape.ts', content: 'x' }] }),
    );
    expect(badPath.ok).toBe(false);
    expect(badPath.code).toBe('INVALID_ARGUMENT');

    const notObject = handler('nope');
    expect(notObject.ok).toBe(false);
    expect(notObject.code).toBe('INVALID_ARGUMENT');
  });

  it('replays idempotent submissions without re-validating', () => {
    const repo = new InMemoryDraftBundleRepo();
    const handler = createValidateDraftBundleHandler(repo);
    const req = baseRequest({ idempotencyKey: 'idem-1' });

    const first = handler(req);
    expect(first.ok).toBe(true);
    expect(first.data?.idempotentReplay).toBe(false);

    const second = handler(req);
    expect(second.ok).toBe(true);
    expect(second.data?.idempotentReplay).toBe(true);
    expect(second.data?.digest).toBe(first.data?.digest);
    expect(second.data?.fileCount).toBe(first.data?.fileCount);
  });

  it('reports checksum mismatch and duplicate paths as issues', () => {
    const handler = createValidateDraftBundleHandler(new InMemoryDraftBundleRepo());
    const result = handler(
      baseRequest({
        files: [
          { path: 'a.ts', content: 'hello', sha256: 'deadbeef' },
          { path: 'a.ts', content: 'hello' },
        ],
      }),
    );
    expect(result.ok).toBe(true);
    expect(result.data?.valid).toBe(false);
    const codes = result.data?.issues.map((i) => i.code) ?? [];
    expect(codes).toContain('CHECKSUM_MISMATCH');
    expect(codes).toContain('DUPLICATE_PATH');
  });

  it('rejects unsupported schema version', () => {
    const handler = createValidateDraftBundleHandler(new InMemoryDraftBundleRepo());
    const result = handler(baseRequest({ expectedSchemaVersion: '9.9.9' }));
    expect(result.ok).toBe(false);
    expect(result.code).toBe('SCHEMA_MISMATCH');
  });
});
