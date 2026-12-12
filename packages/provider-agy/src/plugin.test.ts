import { describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  checkCredentialStatuses,
  runProviderConformance,
} from '@archon/provider-contract/conformance';
import { connectProvider } from '@archon/provider-contract/plugin';
import { descriptor } from './descriptor';

const pluginEntry = resolve(import.meta.dir, 'plugin.ts');
const fakeAgyScript = resolve(import.meta.dir, 'fixtures/fake-agy.ts');
const trackTempRoot = trackTempRoots();

async function createFakeAgyBinDir(): Promise<string> {
  const dir = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-agy-plugin-test-')));
  const wrapper = join(dir, 'agy');
  writeFileSync(
    wrapper,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --no-env-file ${JSON.stringify(fakeAgyScript)} "$@"\n`,
    'utf8'
  );
  chmodSync(wrapper, 0o755);
  return dir;
}

describe('archon-provider-agy stdio plugin', () => {
  test('connects over stdio and passes full provider conformance suite', async () => {
    const fakeBinDir = await createFakeAgyBinDir();
    const fakeBinary = join(fakeBinDir, 'agy');
    const child = spawn(process.execPath, ['--no-env-file', pluginEntry], {
      env: { ...process.env, PATH: `${fakeBinDir}:${process.env.PATH ?? ''}` },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const closed = new Promise<number | null>(resolveClose => child.once('close', resolveClose));

    const client = await connectProvider({
      readable: Readable.toWeb(child.stdout),
      writable: Writable.toWeb(child.stdin),
    });

    try {
      expect(client.descriptor).toEqual(descriptor);
      const assistantConfig = { agyBinaryPath: fakeBinary };

      const violations = await runProviderConformance({
        capabilities: client.getCapabilities(),
        turns: [
          {
            name: 'stdio basic turn',
            run: () => client.sendQuery('hello-stdio', tmpdir(), undefined, { assistantConfig }),
          },
          {
            name: 'stdio hook-enforced turn',
            run: () =>
              client.sendQuery('hook-turn', tmpdir(), undefined, {
                assistantConfig,
                nodeConfig: { denied_tools: ['run_command'] },
              }),
          },
        ],
        toolTurn: {
          name: 'stdio tool turn',
          run: () => client.sendQuery('tool-turn', tmpdir(), undefined, { assistantConfig }),
        },
        failureCases: [
          {
            name: 'stdio auth failure',
            expected: 'auth',
            evidence: 'Authentication required',
            run: () => client.sendQuery('fail-auth', tmpdir(), undefined, { assistantConfig }),
          },
        ],
      });
      expect(violations).toEqual([]);

      const credViolations = await checkCredentialStatuses([
        {
          name: 'stdio usable',
          expected: 'usable',
          secret: 'stdio-secret-token-9999',
          check: () =>
            client.checkCredential({
              assistantConfig,
              env: { GEMINI_API_KEY: 'stdio-secret-token-9999' },
              signal: AbortSignal.timeout(5000),
            }),
        },
      ]);
      expect(credViolations).toEqual([]);

      const catalog = await client.listModels({
        scope: 'install',
        env: {},
        signal: AbortSignal.timeout(5000),
      });
      if (catalog.state !== 'models') throw new Error(`not_connected: ${catalog.state}`);
      expect(catalog.models.length).toBeGreaterThan(0);

      const diag = await client.diagnose({
        assistantConfig,
        signal: AbortSignal.timeout(5000),
      });
      expect(diag.checks.every(check => check.status === 'ok')).toBe(true);

      // The plugin's stdout carries only protocol frames: a log line written there reads as an
      // invalid message and fails the turn before it can report anything. A quota turn is the
      // path that can go wrong quietly, because its notice arrives as ordinary assistant text.
      const quota = await Array.fromAsync(
        client.sendQuery('quota-turn', tmpdir(), undefined, { assistantConfig })
      );
      const result = quota.find(chunk => chunk.type === 'result');
      if (result?.type !== 'result' || result.failure === undefined) {
        throw new Error(`expected a typed failure, got ${JSON.stringify(result)}`);
      }
      expect(result.failure.class).toBe('quota_exhausted');
      expect(result.failure.evidence).toContain('Individual quota reached');
    } finally {
      await client.close();
      child.stdin.end();
      await closed;
    }
  });
});
