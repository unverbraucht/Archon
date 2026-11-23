import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { NodeConfig, ProviderEvent, ProviderWarning } from '@archon/provider-contract';
import {
  hookMatcherPolicySchema,
  type HookAuditEntry,
  type HookMatcherPolicy,
  type HookPolicy,
} from './hook-eval';

export interface PreparedTurnHooks {
  /** Ephemeral directory mounted via `--add-dir` so `agy` discovers `.agents/hooks.json`. */
  dir: string;
  /** Append-only NDJSON file where `--hook-eval` records each hook execution. */
  eventLogPath: string;
  /** Non-fatal translation warnings (e.g., unsupported Archon hook event names). */
  warnings: ProviderWarning[];
  /** Remove the ephemeral directory when the turn completes or cancels. */
  cleanup: () => Promise<void>;
}

const ARCHON_TO_AGY_EVENT: Readonly<
  Record<string, 'PreToolUse' | 'PostToolUse' | 'SessionStart' | 'PreInvocation' | 'Stop'>
> = {
  PreToolUse: 'PreToolUse',
  PostToolUse: 'PostToolUse',
  SessionStart: 'SessionStart',
  UserPromptSubmit: 'PreInvocation',
  Stop: 'Stop',
};

function shellQuote(arg: string): string {
  if (process.platform === 'win32') {
    return `"${arg.replaceAll('"', '\\"')}"`;
  }
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

/**
 * Build the shell command Antigravity executes for our hook evaluator.
 * In source checkouts `process.execPath` is `bun`; in compiled binaries it is the binary itself.
 */
export function buildHookEvalCommand(
  policyPath: string,
  selfEntryPath = resolve(import.meta.dir, 'plugin.ts')
): string {
  const execBase = process.execPath.toLowerCase();
  const isBunRuntime =
    execBase.endsWith('/bun') || execBase.endsWith('\\bun.exe') || execBase === 'bun';
  const parts = isBunRuntime
    ? [process.execPath, '--no-env-file', selfEntryPath, '--hook-eval', policyPath]
    : [process.execPath, '--hook-eval', policyPath];
  return parts.map(shellQuote).join(' ');
}

function parseMatchers(entries: readonly unknown[]): HookMatcherPolicy[] {
  const parsedMatchers: HookMatcherPolicy[] = [];
  for (const item of entries) {
    const parsed = hookMatcherPolicySchema.safeParse(item);
    if (parsed.success) parsedMatchers.push(parsed.data);
  }
  return parsedMatchers;
}

function parseNodeHooks(rawHooks: unknown): {
  mapped: Record<string, HookMatcherPolicy[]>;
  warnings: ProviderWarning[];
} {
  const mapped: Record<string, HookMatcherPolicy[]> = {};
  const warnings: ProviderWarning[] = [];
  if (!rawHooks || typeof rawHooks !== 'object' || Array.isArray(rawHooks)) {
    return { mapped, warnings };
  }

  for (const [event, entries] of Object.entries(rawHooks as Record<string, unknown>)) {
    if (!Array.isArray(entries) || entries.length === 0) continue;
    const agyEvent = ARCHON_TO_AGY_EVENT[event];
    if (!agyEvent) {
      warnings.push({
        code: 'agy.hook_event_unsupported',
        message: `Antigravity (agy) does not support the '${event}' workflow hook event; it was skipped.`,
      });
      continue;
    }
    const parsedMatchers = parseMatchers(entries);
    if (parsedMatchers.length > 0) {
      mapped[agyEvent] = [...(mapped[agyEvent] ?? []), ...parsedMatchers];
    }
  }

  return { mapped, warnings };
}

function maxHookTimeout(entries: readonly HookMatcherPolicy[] | undefined): number {
  if (!entries || entries.length === 0) return 15;
  return Math.max(15, ...entries.map(entry => entry.timeout ?? 15));
}

function buildAgyHooksJson(policy: HookPolicy, command: string): Record<string, unknown> {
  const hookSpec: Record<string, unknown> = {};
  const hasToolPolicy = policy.allowedTools !== undefined || (policy.deniedTools?.length ?? 0) > 0;
  const hasPreToolHooks = (policy.hooks.PreToolUse?.length ?? 0) > 0;
  if (hasToolPolicy || hasPreToolHooks) {
    const timeout = maxHookTimeout(policy.hooks.PreToolUse);
    hookSpec.PreToolUse = [{ matcher: '*', hooks: [{ type: 'command', command, timeout }] }];
  }
  if ((policy.hooks.PostToolUse?.length ?? 0) > 0) {
    // One catch-all matcher avoids duplicate evaluator spawns when multiple YAML matchers overlap.
    const timeout = maxHookTimeout(policy.hooks.PostToolUse);
    hookSpec.PostToolUse = [{ matcher: '*', hooks: [{ type: 'command', command, timeout }] }];
  }
  for (const flatEvent of ['SessionStart', 'PreInvocation', 'Stop'] as const) {
    const entries = policy.hooks[flatEvent];
    if (entries && entries.length > 0) {
      const timeout = maxHookTimeout(entries);
      hookSpec[flatEvent] = [{ type: 'command', command, timeout }];
    }
  }
  return Object.keys(hookSpec).length > 0 ? { 'archon-hooks': hookSpec } : {};
}

/**
 * Prepare an ephemeral `--add-dir` directory containing `.agents/hooks.json` when the node
 * configures tool restrictions or workflow hooks. Returns `undefined` when nothing is needed.
 */
export async function prepareTurnHooks(
  nodeConfig: NodeConfig | undefined,
  selfEntryPath?: string
): Promise<{ prepared?: PreparedTurnHooks; warnings: ProviderWarning[] }> {
  if (!nodeConfig) return { warnings: [] };
  const hasToolPolicy =
    nodeConfig.allowed_tools !== undefined || (nodeConfig.denied_tools?.length ?? 0) > 0;
  const { mapped, warnings } = parseNodeHooks(nodeConfig.hooks);
  const hasHooks = Object.keys(mapped).length > 0;
  if (!hasToolPolicy && !hasHooks) return { warnings };

  const dir = await mkdtemp(join(tmpdir(), 'archon-agy-hooks-'));
  const agentsDir = join(dir, '.agents');
  await mkdir(agentsDir, { recursive: true });
  const policyPath = join(dir, 'policy.json');
  const eventLogPath = join(dir, 'hook-events.jsonl');

  const policy: HookPolicy = {
    ...(nodeConfig.allowed_tools !== undefined ? { allowedTools: nodeConfig.allowed_tools } : {}),
    ...(nodeConfig.denied_tools !== undefined ? { deniedTools: nodeConfig.denied_tools } : {}),
    hooks: mapped,
    eventLogPath,
  };
  await writeFile(policyPath, JSON.stringify(policy, null, 2), 'utf8');

  const command = buildHookEvalCommand(policyPath, selfEntryPath);
  const hooksJson = buildAgyHooksJson(policy, command);
  await writeFile(join(agentsDir, 'hooks.json'), JSON.stringify(hooksJson, null, 2), 'utf8');

  return {
    warnings,
    prepared: {
      dir,
      eventLogPath,
      warnings,
      cleanup: async () => {
        await rm(dir, { recursive: true, force: true });
      },
    },
  };
}

/** Read newly appended complete hook audit lines synchronously and return Archon `hook` events. */
export function drainHookAuditEvents(
  eventLogPath: string,
  seenLines: number
): { events: Extract<ProviderEvent, { type: 'hook' }>[]; seenLines: number } {
  let content: string;
  try {
    content = readFileSync(eventLogPath, 'utf8');
  } catch {
    return { events: [], seenLines };
  }
  // Only advance over newline-terminated lines so a concurrent append is never skipped mid-write.
  const segments = content.split('\n');
  segments.pop();
  const completeLines = segments.filter(line => line.trim().length > 0);
  if (completeLines.length <= seenLines) return { events: [], seenLines };

  const events: Extract<ProviderEvent, { type: 'hook' }>[] = [];
  for (const line of completeLines.slice(seenLines)) {
    try {
      const entry = JSON.parse(line) as HookAuditEntry;
      events.push({
        type: 'hook',
        hookId: entry.hookId,
        hookName: entry.hookName,
        hookEvent: entry.hookEvent,
        status: entry.status,
        exitCode: entry.exitCode,
      });
    } catch {
      /* Skip malformed lines already terminated by newline. */
    }
  }
  return { events, seenLines: completeLines.length };
}
