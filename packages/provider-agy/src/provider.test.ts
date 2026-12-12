import { describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  checkCredentialStatuses,
  runProviderConformance,
} from '@archon/provider-contract/conformance';
import type { AcpSpawner } from './acp-client';
import { AGY_CAPABILITIES } from './capabilities';
import { AgyProvider } from './provider';

const fakeAgyScript = resolve(import.meta.dir, 'fixtures/fake-agy.ts');
const pluginEntry = resolve(import.meta.dir, 'plugin.ts');
const trackTempRoot = trackTempRoots();

function createFakeSpawner(extraEnv: Record<string, string> = {}): {
  spawner: AcpSpawner;
  spawnedArgs: string[][];
} {
  const spawnedArgs: string[][] = [];
  const spawner: AcpSpawner = ({ args, cwd, env }) => {
    spawnedArgs.push([...args]);
    return spawn(process.execPath, ['--no-env-file', fakeAgyScript, ...args], {
      cwd,
      env: { ...env, ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  };
  return { spawner, spawnedArgs };
}

async function createFakeBinaryWrapper(): Promise<string> {
  const dir = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-fake-agy-bin-')));
  const wrapper = join(dir, 'agy');
  writeFileSync(
    wrapper,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --no-env-file ${JSON.stringify(fakeAgyScript)} "$@"\n`,
    'utf8'
  );
  chmodSync(wrapper, 0o755);
  return wrapper;
}

describe('AgyProvider conformance and runtime behavior', () => {
  test('passes @archon/provider-contract conformance suite in-process', async () => {
    const wrapper = await createFakeBinaryWrapper();
    const { spawner } = createFakeSpawner();
    const provider = new AgyProvider(spawner, pluginEntry);
    const assistantConfig = { agyBinaryPath: wrapper };

    const violations = await runProviderConformance({
      capabilities: AGY_CAPABILITIES,
      turns: [
        {
          name: 'basic turn',
          run: () => provider.sendQuery('hello', tmpdir(), undefined, { assistantConfig }),
        },
        {
          name: 'structured output turn',
          run: () =>
            provider.sendQuery('return json', tmpdir(), undefined, {
              assistantConfig,
              outputFormat: {
                type: 'json_schema',
                schema: { type: 'object', properties: { answer: { type: 'string' } } },
              },
            }),
        },
      ],
      toolTurn: {
        name: 'tool turn with completed and interrupted call',
        run: () => provider.sendQuery('tool-turn', tmpdir(), undefined, { assistantConfig }),
      },
      failureCases: [
        {
          name: 'auth failure (-32000)',
          expected: 'auth',
          evidence: 'Authentication required',
          run: () => provider.sendQuery('fail-auth', tmpdir(), undefined, { assistantConfig }),
        },
        {
          name: 'unknown model (-32602)',
          expected: 'misconfigured',
          evidence: 'Unknown model: bad-model',
          run: () =>
            provider.sendQuery('hello', tmpdir(), undefined, {
              assistantConfig,
              model: 'bad-model',
            }),
        },
        {
          name: 'process crash',
          expected: 'transient',
          evidence: 'fatal fake agy crash',
          run: () => provider.sendQuery('fail-crash', tmpdir(), undefined, { assistantConfig }),
        },
      ],
    });

    expect(violations).toEqual([]);

    const credViolations = await checkCredentialStatuses([
      {
        name: 'usable',
        expected: 'usable',
        secret: 'agy-test-secret-token-1234',
        check: () =>
          provider.checkCredential({
            assistantConfig,
            env: { GEMINI_API_KEY: 'agy-test-secret-token-1234' },
            signal: AbortSignal.timeout(5000),
          }),
      },
      {
        name: 'not_connected',
        expected: 'not_connected',
        secret: 'agy-test-secret-token-5678',
        check: () =>
          new AgyProvider(createFakeSpawner({ FAKE_AGY_AUTH: 'none' }).spawner).checkCredential({
            assistantConfig,
            env: { GEMINI_API_KEY: 'agy-test-secret-token-5678' },
            signal: AbortSignal.timeout(5000),
          }),
      },
    ]);
    expect(credViolations).toEqual([]);
  });

  test('enforces denied_tools via ephemeral --add-dir hooks and emits hook events', async () => {
    const wrapper = await createFakeBinaryWrapper();
    const { spawner, spawnedArgs } = createFakeSpawner();
    const provider = new AgyProvider(spawner, pluginEntry);

    const chunks = await Array.fromAsync(
      provider.sendQuery('hook-turn', tmpdir(), undefined, {
        assistantConfig: { agyBinaryPath: wrapper, sandbox: true },
        nodeConfig: { denied_tools: ['run_command'] },
      })
    );

    expect(spawnedArgs[0]).toContain('--sandbox');
    expect(spawnedArgs[0]).toContain('--add-dir');
    expect(chunks.some(c => c.type === 'tool_call_update' && c.status === 'failed')).toBe(true);
    expect(
      chunks.some(
        c =>
          c.type === 'hook' && c.hookName === 'archon-tool-policy' && c.hookEvent === 'PreToolUse'
      )
    ).toBe(true);
    const result = chunks.find(c => c.type === 'result');
    expect(result?.type === 'result' && result.text).toBe('Hook denied tool.');
  });

  test('enforces denied_tools through ACP permission responses without hook enforcement', async () => {
    const wrapper = await createFakeBinaryWrapper();
    const { spawner } = createFakeSpawner();
    const provider = new AgyProvider(spawner, pluginEntry);

    const chunks = await Array.fromAsync(
      provider.sendQuery('permission-turn', tmpdir(), undefined, {
        assistantConfig: { agyBinaryPath: wrapper },
        // The fake never evaluates hooks for this turn, so a denial can only come from
        // the ACP `session/request_permission` answer the client derives from this policy.
        nodeConfig: { denied_tools: ['run_command'] },
      })
    );

    expect(chunks.some(c => c.type === 'tool_call_update' && c.status === 'failed')).toBe(true);
    const result = chunks.find(c => c.type === 'result');
    expect(result?.type === 'result' && result.text).toBe('Permission denied.');
  });

  test('cancels a denied tool call when the offered permission options cannot refuse it', async () => {
    const wrapper = await createFakeBinaryWrapper();
    const { spawner } = createFakeSpawner();
    const provider = new AgyProvider(spawner, pluginEntry);

    const chunks = await Array.fromAsync(
      provider.sendQuery('permission-turn-allow-only', tmpdir(), undefined, {
        assistantConfig: { agyBinaryPath: wrapper },
        nodeConfig: { denied_tools: ['run_command'] },
      })
    );

    expect(chunks.some(c => c.type === 'tool_call_update' && c.status === 'failed')).toBe(true);
    const result = chunks.find(c => c.type === 'result');
    expect(result?.type === 'result' && result.text).toBe('Permission denied.');
  });

  test('skipPermissions starts the CLI with the flag, and the tool policy still arrives as a hook', async () => {
    const wrapper = await createFakeBinaryWrapper();
    const { spawner, spawnedArgs } = createFakeSpawner();
    const provider = new AgyProvider(spawner, pluginEntry);
    const assistantConfig = { agyBinaryPath: wrapper };

    // Default: the CLI prompts, and the client answers from the node's policy.
    await Array.fromAsync(
      provider.sendQuery('ping', tmpdir(), undefined, {
        assistantConfig,
        nodeConfig: { denied_tools: ['run_command'] },
      })
    );
    const optIn = spawnedArgs.at(-1) ?? [];
    expect(optIn).not.toContain('--dangerously-skip-permissions');

    // Opted in: the CLI asks nothing, so the answer below comes from the hook alone —
    // the CLI evaluates and honours a hook denial with this flag set.
    await Array.fromAsync(
      provider.sendQuery('ping', tmpdir(), undefined, {
        assistantConfig: { ...assistantConfig, skipPermissions: true },
        nodeConfig: { denied_tools: ['run_command'] },
      })
    );
    const unsafe = spawnedArgs.at(-1) ?? [];
    expect(unsafe).toContain('--dangerously-skip-permissions');
    // The hook directory is still mounted, which is what keeps the denial enforced.
    const hookDirAt = unsafe.lastIndexOf('--add-dir');
    expect(hookDirAt).toBeGreaterThan(-1);
    expect(unsafe[hookDirAt + 1]).toContain('archon-agy-hooks-');

    // With the CLI asking nothing, the hook is the only refusal left — and it refuses.
    const chunks = await Array.fromAsync(
      provider.sendQuery('hook-turn', tmpdir(), undefined, {
        assistantConfig: { ...assistantConfig, skipPermissions: true },
        nodeConfig: { denied_tools: ['run_command'] },
      })
    );
    expect(chunks.some(c => c.type === 'tool_call_update' && c.status === 'failed')).toBe(true);
    const result = chunks.find(c => c.type === 'result');
    expect(result?.type === 'result' && result.text).toBe('Hook denied tool.');
  });

  test('classifies an in-band quota notice as an exhausted window with its reset', async () => {
    const wrapper = await createFakeBinaryWrapper();
    const { spawner } = createFakeSpawner();
    const provider = new AgyProvider(spawner, pluginEntry);

    const before = Date.now();
    const chunks = await Array.fromAsync(
      provider.sendQuery('quota-turn', tmpdir(), undefined, {
        assistantConfig: { agyBinaryPath: wrapper },
      })
    );
    const result = chunks.find(c => c.type === 'result');
    expect(result?.type === 'result' && result.isError).toBe(true);
    if (result?.type !== 'result' || result.failure === undefined) {
      throw new Error('expected a typed failure on the result chunk');
    }
    expect(result.failure.class).toBe('quota_exhausted');
    expect(result.failure.evidence).toContain('Individual quota reached');
    const resetAt = Date.parse(result.failure.resetAt ?? '');
    expect(resetAt - before).toBeGreaterThan(120_000);
    expect(resetAt - before).toBeLessThanOrEqual(151_000 + 2_000);
    // The notice is what the operator sees in the log; the node never reports it as output.
    expect(result.text).toBeUndefined();
  });

  test('a quota notice that names no reset stays exhausted and carries no deadline', async () => {
    const wrapper = await createFakeBinaryWrapper();
    const { spawner } = createFakeSpawner();
    const provider = new AgyProvider(spawner, pluginEntry);

    const chunks = await Array.fromAsync(
      provider.sendQuery('quota-turn-no-reset', tmpdir(), undefined, {
        assistantConfig: { agyBinaryPath: wrapper },
      })
    );
    const result = chunks.find(c => c.type === 'result');
    if (result?.type !== 'result' || result.failure === undefined) {
      throw new Error('expected a typed failure on the result chunk');
    }
    expect(result.failure.class).toBe('quota_exhausted');
    expect(result.failure.resetAt).toBeUndefined();
  });

  test('passes systemPrompt via ACP _meta, supports resume/fork fallback, and parses structuredOutput', async () => {
    const wrapper = await createFakeBinaryWrapper();
    const { spawner } = createFakeSpawner();
    const provider = new AgyProvider(spawner, pluginEntry);
    const assistantConfig = { agyBinaryPath: wrapper };

    const sysChunks = await Array.fromAsync(
      provider.sendQuery('ping', tmpdir(), undefined, {
        assistantConfig,
        appendSystemPrompt: 'Be concise',
      })
    );
    const sysResult = sysChunks.find(c => c.type === 'result');
    expect(sysResult?.type === 'result' && sysResult.text).toBe('sys:Be concise|reply:ping');

    const resumedChunks = await Array.fromAsync(
      provider.sendQuery('again', tmpdir(), 'existing-session-1', { assistantConfig })
    );
    const resumedResult = resumedChunks.find(c => c.type === 'result');
    expect(resumedResult?.type === 'result' && resumedResult.resumed).toBe(true);
    expect(resumedResult?.type === 'result' && resumedResult.sessionId).toBe('existing-session-1');

    const forkChunks = await Array.fromAsync(
      provider.sendQuery('forked', tmpdir(), 'existing-session-1', {
        assistantConfig,
        forkSession: true,
      })
    );
    expect(forkChunks.some(c => c.type === 'warning' && c.code === 'agy.fork_unsupported')).toBe(
      true
    );
    const forkResult = forkChunks.find(c => c.type === 'result');
    expect(forkResult?.type === 'result' && forkResult.resumed).toBe(false);

    const structuredChunks = await Array.fromAsync(
      provider.sendQuery('give json', tmpdir(), undefined, {
        assistantConfig,
        outputFormat: { type: 'json_schema', schema: { type: 'object' } },
      })
    );
    const structuredResult = structuredChunks.find(c => c.type === 'result');
    expect(structuredResult?.type === 'result' && structuredResult.structuredOutput).toEqual({
      answer: 'ok',
      count: 2,
    });
  });

  test('cancellation sends session/cancel, closes open tool calls, and does not settle', async () => {
    const wrapper = await createFakeBinaryWrapper();
    const { spawner } = createFakeSpawner();
    const provider = new AgyProvider(spawner, pluginEntry);
    const controller = new AbortController();
    const chunks: unknown[] = [];

    let threw = false;
    try {
      for await (const chunk of provider.sendQuery('cancel-me', tmpdir(), undefined, {
        assistantConfig: { agyBinaryPath: wrapper },
        abortSignal: controller.signal,
      })) {
        chunks.push(chunk);
        if (chunk.type === 'tool_call') controller.abort(new Error('cancelled by test'));
      }
    } catch {
      threw = true;
    }

    expect(threw).toBe(true);
    expect(chunks.some(c => (c as { type: string }).type === 'settled')).toBe(false);
    expect(
      chunks.some(
        c =>
          (c as { type: string; status?: string }).type === 'tool_call_update' &&
          (c as { status?: string }).status === 'cancelled'
      )
    ).toBe(true);
  });

  test('diagnose and listModels report binary, auth, and ACP models', async () => {
    const wrapper = await createFakeBinaryWrapper();
    const { spawner } = createFakeSpawner();
    const provider = new AgyProvider(spawner, pluginEntry);

    const diag = await provider.diagnose({
      assistantConfig: { agyBinaryPath: wrapper },
      signal: AbortSignal.timeout(5000),
    });
    expect(diag.checks.map(c => c.status)).toEqual(['ok', 'ok']);

    const prevPath = process.env.PATH;
    process.env.PATH = `${resolve(wrapper, '..')}:${prevPath ?? ''}`;
    try {
      const listed = await provider.listModels({
        scope: 'install',
        env: {},
        signal: AbortSignal.timeout(5000),
      });
      if (listed.state !== 'models') throw new Error(`not_connected: ${listed.state}`);
      expect(listed.models).toEqual([
        { id: 'gemini-3.8-flash-medium', label: 'Gemini 3.8 Flash (Medium)' },
        { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      ]);
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
  });

  test('handles spawn ENOENT without hanging, rejects container exec, and redacts crash stderr from checkCredential/diagnose', async () => {
    const wrapper = await createFakeBinaryWrapper();
    const enoentSpawner: AcpSpawner = ({ cwd, env }) =>
      spawn('/nonexistent/agy-binary-that-does-not-exist', [], {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    const enoentProvider = new AgyProvider(enoentSpawner, pluginEntry);
    const enoentChunks = await Array.fromAsync(
      enoentProvider.sendQuery('hello', tmpdir(), undefined, {
        assistantConfig: { agyBinaryPath: wrapper },
      })
    );
    const enoentResult = enoentChunks.find(c => c.type === 'result');
    expect(enoentResult?.type === 'result' && enoentResult.failure?.class).toBe('misconfigured');
    expect(enoentChunks.at(-1)).toEqual({ type: 'settled' });

    // Container execution must fail fast and never downgrade to host.
    const { spawner } = createFakeSpawner();
    const provider = new AgyProvider(spawner, pluginEntry);
    const containerChunks = await Array.fromAsync(
      provider.sendQuery('hello', tmpdir(), undefined, {
        assistantConfig: { agyBinaryPath: wrapper },
        execContext: { kind: 'container', containerId: 'cid-1' },
      })
    );
    const containerResult = containerChunks.find(c => c.type === 'result');
    expect(containerResult?.type === 'result' && containerResult.failure?.class).toBe(
      'misconfigured'
    );
    expect(
      await provider.checkCredential({
        assistantConfig: { agyBinaryPath: wrapper },
        execContext: { kind: 'container', containerId: 'cid-1' },
        env: {},
        signal: AbortSignal.timeout(5000),
      })
    ).toEqual({ state: 'not_checked', source: 'native' });

    // Crashing stderr containing a secret must never appear in checkCredential or diagnose output.
    const secret = 'SUPER_SECRET_GEMINI_TOKEN_987654';
    const leakySpawner: AcpSpawner = ({ cwd, env }) =>
      spawn('sh', ['-c', `echo "leak:${secret}" >&2; exit 2`], {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    const leakyProvider = new AgyProvider(leakySpawner, pluginEntry);
    const credStatus = await leakyProvider.checkCredential({
      assistantConfig: { agyBinaryPath: wrapper },
      env: { GEMINI_API_KEY: secret },
      signal: AbortSignal.timeout(5000),
    });
    expect(credStatus.state).toBe('check_failed');
    expect(JSON.stringify(credStatus)).not.toContain(secret);

    const diag = await leakyProvider.diagnose({
      assistantConfig: { agyBinaryPath: wrapper },
      signal: AbortSignal.timeout(5000),
    });
    expect(JSON.stringify(diag)).not.toContain(secret);
  });
});
