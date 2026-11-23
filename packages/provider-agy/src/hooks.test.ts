import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  evaluateHookPayload,
  evaluateToolAccess,
  matchesToolRule,
  type HookPolicy,
} from './hook-eval';
import { drainHookAuditEvents, prepareTurnHooks } from './hooks';

describe('tool restriction matching', () => {
  test('supports exact names, wildcards, and Tool(specifier) prefixes', () => {
    expect(matchesToolRule('run_command', 'run_command', undefined)).toBe(true);
    expect(matchesToolRule('run_command', 'view_file', undefined)).toBe(false);
    expect(matchesToolRule('browser_*', 'browser_click_element', undefined)).toBe(true);
    expect(matchesToolRule('run_command(git)', 'run_command', { CommandLine: 'git status' })).toBe(
      true
    );
    expect(matchesToolRule('run_command(git)', 'run_command', { CommandLine: 'gitk' })).toBe(false);
    expect(matchesToolRule('run_command(git)', 'run_command', { CommandLine: 'rm -rf /' })).toBe(
      false
    );
    expect(matchesToolRule('write_to_file(src/)', 'write_to_file', { Path: 'src/a.ts' })).toBe(
      true
    );
    expect(
      matchesToolRule('write_to_file(src/)', 'write_to_file', { Path: 'src-other/a.ts' })
    ).toBe(false);
    expect(
      matchesToolRule('run_command(npm run *)', 'run_command', { CommandLine: 'npm run test' })
    ).toBe(true);
  });

  test('denied_tools overrides allowed_tools and empty allowed_tools denies all tools', () => {
    const policy = { allowedTools: ['run_command', 'view_file'], deniedTools: ['run_command(rm)'] };
    expect(evaluateToolAccess(policy, 'view_file', undefined)).toEqual({ allowed: true });
    expect(evaluateToolAccess(policy, 'run_command', { CommandLine: 'git status' })).toEqual({
      allowed: true,
    });
    expect(evaluateToolAccess(policy, 'run_command', { CommandLine: 'rm -rf tmp' }).allowed).toBe(
      false
    );
    expect(evaluateToolAccess(policy, 'write_to_file', undefined).allowed).toBe(false);
    expect(evaluateToolAccess({ allowedTools: [] }, 'view_file', undefined).allowed).toBe(false);
  });
});

describe('lifecycle hook evaluation', () => {
  test('translates PreToolUse YAML hooks (Claude and Antigravity shapes)', () => {
    const policy: HookPolicy = {
      hooks: {
        PreToolUse: [
          {
            matcher: 'write_to_file',
            response: {
              hookSpecificOutput: {
                permissionDecision: 'deny',
                permissionDecisionReason: 'Read-only node',
              },
            },
          },
          {
            matcher: 'run_command',
            response: {
              decision: 'allow',
              overwrite: { CommandLine: 'echo safe' },
            },
          },
        ],
      },
    };

    const denied = evaluateHookPayload(policy, {
      hookEventName: 'PreToolUse',
      toolCall: { id: 't1', name: 'write_to_file', args: {} },
    });
    expect(denied.output).toEqual({ decision: 'deny', reason: 'Read-only node' });

    const rewritten = evaluateHookPayload(policy, {
      hookEventName: 'PreToolUse',
      toolCall: { id: 't2', name: 'run_command', args: { CommandLine: 'ls' } },
    });
    expect(rewritten.output).toEqual({
      decision: 'allow',
      overwrite: { CommandLine: 'echo safe' },
    });
  });

  test('translates SessionStart, PreInvocation, and Stop hooks', () => {
    const policy: HookPolicy = {
      hooks: {
        SessionStart: [{ response: { additionalContext: 'Always run tests.' } }],
        PreInvocation: [{ response: { decision: 'block', reason: 'Prompt rejected' } }],
        Stop: [{ response: { decision: 'block', reason: 'Finish verification first.' } }],
      },
    };

    expect(evaluateHookPayload(policy, { hookEventName: 'SessionStart' }).output).toEqual({
      injectSteps: [{ systemMessage: { systemMessage: 'Always run tests.' } }],
    });
    expect(evaluateHookPayload(policy, { hookEventName: 'PreInvocation' }).output).toEqual({
      injectSteps: [{ errorMessage: { userMessage: 'Prompt rejected' } }],
      terminationBehavior: 'terminate',
    });
    expect(
      evaluateHookPayload(policy, { hookEventName: 'Stop', continuationActive: false }).output
    ).toEqual({ decision: 'continue', reason: 'Finish verification first.' });
    expect(
      evaluateHookPayload(policy, { hookEventName: 'Stop', continuationActive: true }).output
    ).toEqual({ decision: 'stop' });
  });
});

describe('ephemeral turn hook bundle', () => {
  test('writes .agents/hooks.json, executes --hook-eval, logs audit events, and cleans up', async () => {
    const pluginEntry = resolve(import.meta.dir, 'plugin.ts');
    const { prepared, warnings } = await prepareTurnHooks(
      {
        denied_tools: ['run_command'],
        hooks: {
          SessionStart: [{ response: { systemMessage: 'Hello from hook' } }],
          WorktreeCreate: [{ response: { ok: true } }],
        },
      },
      pluginEntry
    );

    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.code).toBe('agy.hook_event_unsupported');
    expect(prepared).toBeDefined();
    if (!prepared) return;

    const hooksJsonPath = join(prepared.dir, '.agents', 'hooks.json');
    expect(existsSync(hooksJsonPath)).toBe(true);
    const hooksJson = JSON.parse(readFileSync(hooksJsonPath, 'utf8')) as {
      'archon-hooks': { PreToolUse: { hooks: { command: string }[] }[] };
    };
    const command = hooksJson['archon-hooks'].PreToolUse[0].hooks[0].command;

    const proc = spawnSync('sh', ['-c', command], {
      input: JSON.stringify({
        hookEventName: 'PreToolUse',
        toolCall: { id: 'call_1', name: 'run_command', args: { CommandLine: 'ls' } },
      }),
      encoding: 'utf8',
    });
    expect(proc.status).toBe(0);
    expect(JSON.parse(proc.stdout)).toEqual({
      decision: 'deny',
      reason: "Tool 'run_command' is denied by Archon workflow policy.",
    });

    const drained = drainHookAuditEvents(prepared.eventLogPath, 0);
    expect(drained.seenLines).toBe(1);
    expect(drained.events).toEqual([
      {
        type: 'hook',
        hookId: 'PreToolUse:call_1',
        hookName: 'archon-tool-policy',
        hookEvent: 'PreToolUse',
        status: 'succeeded',
        exitCode: 0,
      },
    ]);

    // A partial line without a trailing newline must wait until completed, never be skipped.
    appendFileSync(
      prepared.eventLogPath,
      '{"hookId":"PostToolUse:call_2","hookName":"archon-node-hooks"',
      'utf8'
    );
    const partial = drainHookAuditEvents(prepared.eventLogPath, drained.seenLines);
    expect(partial.events).toEqual([]);
    expect(partial.seenLines).toBe(1);

    appendFileSync(
      prepared.eventLogPath,
      ',"hookEvent":"PostToolUse","status":"succeeded","exitCode":0}\n',
      'utf8'
    );
    const completed = drainHookAuditEvents(prepared.eventLogPath, partial.seenLines);
    expect(completed.seenLines).toBe(2);
    expect(completed.events).toEqual([
      {
        type: 'hook',
        hookId: 'PostToolUse:call_2',
        hookName: 'archon-node-hooks',
        hookEvent: 'PostToolUse',
        status: 'succeeded',
        exitCode: 0,
      },
    ]);

    const dir = prepared.dir;
    await prepared.cleanup();
    expect(existsSync(dir)).toBe(false);
  });
});
