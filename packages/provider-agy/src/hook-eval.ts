import { appendFileSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

/** Serialized matcher entry written to the per-turn hook policy file. */
export const hookMatcherPolicySchema = z.object({
  matcher: z.string().optional(),
  response: z.record(z.string(), z.unknown()),
  timeout: z.number().positive().optional(),
});
export type HookMatcherPolicy = z.infer<typeof hookMatcherPolicySchema>;

/** Per-turn policy consumed by `--hook-eval <policyPath>`. */
export const hookPolicySchema = z.object({
  allowedTools: z.array(z.string()).optional(),
  deniedTools: z.array(z.string()).optional(),
  hooks: z.record(z.string(), z.array(hookMatcherPolicySchema)).default({}),
  eventLogPath: z.string().optional(),
});
export type HookPolicy = z.infer<typeof hookPolicySchema>;

export interface HookAuditEntry {
  hookId: string;
  hookName: string;
  hookEvent: string;
  status: 'succeeded' | 'failed';
  exitCode: number;
}

interface HookStdinPayload {
  hookEventName?: string;
  toolCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
  continuationActive?: boolean;
}

const SPECIFIER_PATTERN = /^([^(]+)\((.*)\)$/;

function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*');
  return new RegExp(`^${escaped}$`);
}

function firstArgString(args: Record<string, unknown> | undefined): string {
  if (!args) return '';
  for (const key of ['CommandLine', 'command', 'Path', 'TargetFile', 'path', 'url', 'Url']) {
    const value = args[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return '';
}

/**
 * Matches a tool rule from `allowed_tools` / `denied_tools` against a tool call.
 * Supports exact names, `*` wildcards, and `Tool(prefix)` specifiers.
 */
export function matchesToolRule(
  rule: string,
  toolName: string,
  args: Record<string, unknown> | undefined
): boolean {
  const trimmed = rule.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;
  const specMatch = SPECIFIER_PATTERN.exec(trimmed);
  if (specMatch) {
    const [, ruleTool, specifier] = specMatch;
    if (!matchesToolName(ruleTool.trim(), toolName)) return false;
    const target = firstArgString(args);
    if (specifier.includes('*')) return globToRegex(specifier).test(target);
    if (specifier.endsWith('/')) return target.startsWith(specifier);
    return (
      target === specifier ||
      target.startsWith(`${specifier} `) ||
      target.startsWith(`${specifier}/`)
    );
  }
  return matchesToolName(trimmed, toolName);
}

function matchesToolName(ruleTool: string, toolName: string): boolean {
  if (ruleTool === toolName) return true;
  return ruleTool.includes('*') ? globToRegex(ruleTool).test(toolName) : false;
}

/** Evaluate `deniedTools` (highest priority) and `allowedTools` against a tool call. */
export function evaluateToolAccess(
  policy: Pick<HookPolicy, 'allowedTools' | 'deniedTools'>,
  toolName: string,
  args: Record<string, unknown> | undefined
): { allowed: true } | { allowed: false; reason: string } {
  if (policy.deniedTools?.some(rule => matchesToolRule(rule, toolName, args))) {
    return {
      allowed: false,
      reason: `Tool '${toolName}' is denied by Archon workflow policy.`,
    };
  }
  if (policy.allowedTools !== undefined) {
    const permitted = policy.allowedTools.some(rule => matchesToolRule(rule, toolName, args));
    if (!permitted) {
      return {
        allowed: false,
        reason: `Tool '${toolName}' is not in the Archon workflow allowed_tools list.`,
      };
    }
  }
  return { allowed: true };
}

function matcherMatchesTool(matcher: string | undefined, toolName: string): boolean {
  if (!matcher || matcher === '*') return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test(toolName);
  } catch {
    return matcher === toolName;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function translatePreToolUseResponse(response: Record<string, unknown>): Record<string, unknown> {
  const specific = asRecord(response.hookSpecificOutput);
  const rawDecision = specific?.permissionDecision ?? response.decision;
  const reason =
    nonEmptyString(specific?.permissionDecisionReason) ??
    nonEmptyString(response.reason) ??
    nonEmptyString(response.systemMessage);

  if (rawDecision === 'deny' || rawDecision === 'block' || response.continue === false) {
    return { decision: 'deny', reason: reason ?? 'Blocked by Archon PreToolUse hook.' };
  }
  if (rawDecision === 'ask' || rawDecision === 'force_ask') {
    return { decision: rawDecision, ...(reason ? { reason } : {}) };
  }
  const overwrite = asRecord(response.overwrite);
  return {
    decision: 'allow',
    ...(reason ? { reason } : {}),
    ...(overwrite ? { overwrite } : {}),
  };
}

function extractInjectedText(response: Record<string, unknown>): string | undefined {
  const specific =
    typeof response.hookSpecificOutput === 'object' && response.hookSpecificOutput !== null
      ? (response.hookSpecificOutput as Record<string, unknown>)
      : undefined;
  const candidate =
    specific?.additionalContext ?? response.additionalContext ?? response.systemMessage;
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : undefined;
}

function translateInjectionSteps(matchers: readonly HookMatcherPolicy[]): unknown[] {
  const steps: unknown[] = [];
  for (const entry of matchers) {
    if (Array.isArray(entry.response.injectSteps)) {
      steps.push(...entry.response.injectSteps);
      continue;
    }
    const text = extractInjectedText(entry.response);
    if (text) steps.push({ systemMessage: { systemMessage: text } });
  }
  return steps;
}

function evaluatePreToolUse(
  policy: HookPolicy,
  payload: HookStdinPayload
): { output: Record<string, unknown>; hookName: string; shouldAudit: boolean } {
  const toolName = payload.toolCall?.name ?? '';
  const args = payload.toolCall?.args;
  const hasToolPolicy = policy.allowedTools !== undefined || (policy.deniedTools?.length ?? 0) > 0;
  const access = evaluateToolAccess(policy, toolName, args);
  if (!access.allowed) {
    return {
      hookName: 'archon-tool-policy',
      output: { decision: 'deny', reason: access.reason },
      shouldAudit: true,
    };
  }

  let matchedNodeHook = false;
  for (const entry of policy.hooks.PreToolUse ?? []) {
    if (!matcherMatchesTool(entry.matcher, toolName)) continue;
    matchedNodeHook = true;
    const translated = translatePreToolUseResponse(entry.response);
    if (translated.decision !== 'allow' || translated.overwrite !== undefined) {
      return { hookName: 'archon-node-hooks', output: translated, shouldAudit: true };
    }
  }
  return {
    hookName: matchedNodeHook ? 'archon-node-hooks' : 'archon-tool-policy',
    output: { decision: 'allow' },
    shouldAudit: hasToolPolicy || matchedNodeHook,
  };
}

function evaluatePostToolUse(
  policy: HookPolicy,
  payload: HookStdinPayload
): { output: Record<string, unknown>; hookName: string; shouldAudit: boolean } {
  const toolName = payload.toolCall?.name ?? '';
  const matched = (policy.hooks.PostToolUse ?? []).some(entry =>
    matcherMatchesTool(entry.matcher, toolName)
  );
  return { hookName: 'archon-node-hooks', output: {}, shouldAudit: matched };
}

function evaluatePreInvocation(policy: HookPolicy): {
  output: Record<string, unknown>;
  hookName: string;
} {
  const matchers = policy.hooks.PreInvocation ?? [];
  const injectSteps = translateInjectionSteps(matchers);
  for (const entry of matchers) {
    const terminate =
      entry.response.terminationBehavior === 'terminate' ||
      entry.response.decision === 'block' ||
      entry.response.continue === false;
    if (terminate) {
      const reason =
        typeof entry.response.reason === 'string' && entry.response.reason.length > 0
          ? entry.response.reason
          : 'Blocked by Archon hook.';
      return {
        hookName: 'archon-node-hooks',
        output: {
          injectSteps: [...injectSteps, { errorMessage: { userMessage: reason } }],
          terminationBehavior: 'terminate',
        },
      };
    }
  }
  return { hookName: 'archon-node-hooks', output: { injectSteps } };
}

function evaluateStop(
  policy: HookPolicy,
  payload: HookStdinPayload
): { output: Record<string, unknown>; hookName: string } {
  if (payload.continuationActive) {
    return { hookName: 'archon-node-hooks', output: { decision: 'stop' } };
  }
  for (const entry of policy.hooks.Stop ?? []) {
    if (entry.response.decision === 'continue' || entry.response.decision === 'block') {
      const reason = typeof entry.response.reason === 'string' ? entry.response.reason : undefined;
      return {
        hookName: 'archon-node-hooks',
        output: { decision: 'continue', ...(reason ? { reason } : {}) },
      };
    }
  }
  return { hookName: 'archon-node-hooks', output: { decision: 'stop' } };
}

/** Pure hook evaluator: turns an Antigravity hook stdin payload + policy into stdout JSON. */
export function evaluateHookPayload(
  policy: HookPolicy,
  payload: HookStdinPayload
): { output: Record<string, unknown>; audit?: HookAuditEntry } {
  const eventName = payload.hookEventName ?? 'Unknown';
  let result: { output: Record<string, unknown>; hookName: string; shouldAudit?: boolean };
  switch (eventName) {
    case 'PreToolUse':
      result = evaluatePreToolUse(policy, payload);
      break;
    case 'PostToolUse':
      result = evaluatePostToolUse(policy, payload);
      break;
    case 'SessionStart':
      result = {
        hookName: 'archon-node-hooks',
        output: { injectSteps: translateInjectionSteps(policy.hooks.SessionStart ?? []) },
        shouldAudit: (policy.hooks.SessionStart?.length ?? 0) > 0,
      };
      break;
    case 'PreInvocation':
      result = {
        ...evaluatePreInvocation(policy),
        shouldAudit: (policy.hooks.PreInvocation?.length ?? 0) > 0,
      };
      break;
    case 'Stop':
      result = {
        ...evaluateStop(policy, payload),
        shouldAudit: (policy.hooks.Stop?.length ?? 0) > 0,
      };
      break;
    default:
      result = { hookName: 'archon-node-hooks', output: {}, shouldAudit: false };
      break;
  }
  return {
    output: result.output,
    ...(result.shouldAudit
      ? {
          audit: {
            hookId: payload.toolCall?.id
              ? `${eventName}:${payload.toolCall.id}`
              : `${eventName}:${randomUUID()}`,
            hookName: result.hookName,
            hookEvent: eventName,
            status: 'succeeded',
            exitCode: 0,
          },
        }
      : {}),
  };
}

/** CLI entry for `--hook-eval <policyPath>`, called by Antigravity's hook runner. */
export async function runHookEvalFromArgs(argv: readonly string[]): Promise<number> {
  const flagIndex = argv.indexOf('--hook-eval');
  const policyPath = flagIndex >= 0 ? argv[flagIndex + 1] : undefined;
  if (!policyPath) {
    process.stdout.write('{}\n');
    return 1;
  }

  let eventName: string | undefined;
  try {
    const policy = hookPolicySchema.parse(JSON.parse(readFileSync(policyPath, 'utf8')));
    const rawStdin = await new Response(Bun.stdin.stream()).text();
    const payload = rawStdin.trim() ? (JSON.parse(rawStdin) as HookStdinPayload) : {};
    eventName = payload.hookEventName;
    const { output, audit } = evaluateHookPayload(policy, payload);

    if (policy.eventLogPath && audit) {
      try {
        appendFileSync(policy.eventLogPath, `${JSON.stringify(audit)}\n`, 'utf8');
      } catch {
        /* Audit logging is best-effort; never fail the hook response on log I/O. */
      }
    }
    process.stdout.write(`${JSON.stringify(output)}\n`);
    return 0;
  } catch {
    const fallback =
      eventName === 'PreToolUse'
        ? { decision: 'deny', reason: 'Archon hook policy evaluator failed.' }
        : {};
    process.stdout.write(`${JSON.stringify(fallback)}\n`);
    return 1;
  }
}
