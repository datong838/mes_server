import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT = resolve(__dirname, 'run_canary.sh');

interface StatusShape {
  api: string;
  module: string;
  domain: string;
  overall: string;
  cloud: string;
  edge: string;
  consecutiveFailures: number;
  maxFailures: number;
  updatedAt: string;
  pid: number;
}

function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  return new Promise((resolvePromise, reject) => {
    const tick = (): void => {
      if (predicate()) {
        resolvePromise();
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error('timeout waiting for condition'));
        return;
      }
      setTimeout(tick, 100);
    };
    tick();
  });
}

function readStatus(stateDir: string): StatusShape {
  const raw = readFileSync(join(stateDir, 'status.json'), 'utf8');
  return JSON.parse(raw) as StatusShape;
}

function startCanary(stateDir: string, env: Record<string, string>): ChildProcess {
  return spawn('bash', [SCRIPT], {
    env: {
      ...process.env,
      CANARY_STATE_DIR: stateDir,
      CANARY_INTERVAL: '1',
      ...env,
    },
    stdio: 'ignore',
  });
}

function stopCanary(child: ChildProcess): Promise<void> {
  return new Promise((resolvePromise) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolvePromise();
      return;
    }
    child.once('exit', () => resolvePromise());
    child.kill('SIGTERM');
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }, 2000);
  });
}

describe('L3.canary run_canary.sh', () => {
  let stateDir: string;

  beforeAll(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'tnet-canary-test-'));
  });

  afterAll(() => {
    if (stateDir && existsSync(stateDir)) {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('produces a status page with a healthy overall state (normal path)', async () => {
    expect(existsSync(SCRIPT)).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), 'tnet-canary-ok-'));
    // Probe command always succeeds -> cloud+edge up -> healthy.
    const child = startCanary(dir, {
      CANARY_SMOKE_CMD: 'true',
      CANARY_CLOUD_TARGET: 'cloud://probe',
      CANARY_EDGE_TARGET: 'edge://probe',
    });
    try {
      await waitFor(() => existsSync(join(dir, 'status.json')));
      const status = readStatus(dir);
      expect(status.api).toBe('L3.canary');
      expect(status.module).toBe('TNET');
      expect(status.domain).toBe('live');
      expect(status.overall).toBe('healthy');
      expect(status.cloud).toBe('up');
      expect(status.edge).toBe('up');
      expect(status.consecutiveFailures).toBe(0);
      expect(typeof status.updatedAt).toBe('string');
    } finally {
      await stopCanary(child);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects invalid configuration with a non-zero exit code (invalid params)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tnet-canary-bad-'));
    const child = startCanary(dir, { CANARY_PORT: 'not-a-port' });
    const code = await new Promise<number | null>((resolvePromise) => {
      child.once('exit', (c) => resolvePromise(c));
    });
    expect(code).not.toBe(0);
    expect(existsSync(join(dir, 'status.json'))).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it('is idempotent across repeated probe cycles (no duplicate/regressed state)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tnet-canary-idem-'));
    const child = startCanary(dir, {
      CANARY_SMOKE_CMD: 'true',
      CANARY_CLOUD_TARGET: 'cloud://probe',
      CANARY_EDGE_TARGET: 'edge://probe',
    });
    try {
      await waitFor(() => existsSync(join(dir, 'status.json')));
      const first = readStatus(dir);
      // Wait for at least one more probe cycle to overwrite the status file.
      await waitFor(() => {
        const current = readStatus(dir);
        return current.updatedAt !== first.updatedAt;
      });
      const second = readStatus(dir);
      expect(second.overall).toBe('healthy');
      expect(second.consecutiveFailures).toBe(0);
      expect(second.pid).toBe(first.pid);
      expect(second.api).toBe(first.api);
    } finally {
      await stopCanary(child);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
