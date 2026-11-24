import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

interface RpcMessage {
  jsonrpc: '2.0';
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
}

const addDirs: string[] = [];
for (let i = 0; i < process.argv.length; i++) {
  if (process.argv[i] === '--add-dir' && process.argv[i + 1]) {
    addDirs.push(process.argv[i + 1]);
  }
}

const authMode = process.env.FAKE_AGY_AUTH ?? 'ok';
const knownSessions = new Set<string>(['existing-session-1']);
let sessionCounter = 0;
let cancelled = false;
let cancelResolve: (() => void) | undefined;
let lastSystemAppend = '';
let permissionRequestId = 1000;
const pendingPermissions = new Map<number, (optionId: string) => void>();

function write(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
}

function sendUpdate(sessionId: string, update: Record<string, unknown>): void {
  write({ method: 'session/update', params: { sessionId, update } });
}

function runHookCommand(
  command: string,
  toolName: string,
  args: Record<string, unknown>
): { denied: boolean; reason?: string } {
  const proc = spawnSync('sh', ['-c', command], {
    input: JSON.stringify({
      hookEventName: 'PreToolUse',
      toolCall: { id: 'hook_call_1', name: toolName, args },
    }),
    encoding: 'utf8',
  });
  if (proc.status !== 0 || !proc.stdout.trim()) return { denied: false };
  const out = JSON.parse(proc.stdout) as { decision?: string; reason?: string };
  return out.decision === 'deny' ? { denied: true, reason: out.reason } : { denied: false };
}

function collectPreToolCommands(dir: string): string[] {
  const hooksPath = join(dir, '.agents', 'hooks.json');
  if (!existsSync(hooksPath)) return [];
  const hooksFile = JSON.parse(readFileSync(hooksPath, 'utf8')) as Record<
    string,
    { PreToolUse?: { hooks: { command: string }[] }[] }
  >;
  return Object.values(hooksFile).flatMap(spec =>
    (spec.PreToolUse ?? []).flatMap(group => group.hooks.map(handler => handler.command))
  );
}

function runPreToolHooks(
  toolName: string,
  args: Record<string, unknown>
): { denied: boolean; reason?: string } {
  for (const command of addDirs.flatMap(collectPreToolCommands)) {
    const decision = runHookCommand(command, toolName, args);
    if (decision.denied) return decision;
  }
  return { denied: false };
}

const availableModels = [
  { modelId: 'gemini-3.8-flash-medium', name: 'Gemini 3.8 Flash (Medium)' },
  { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
];

const configOptions = [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: 'gemini-3.8-flash',
    options: [
      { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    ],
  },
  {
    id: 'thought_level',
    name: 'Thinking Level',
    category: 'thought_level',
    type: 'select',
    currentValue: 'medium',
    options: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'Extra' },
    ],
  },
];

const permissionOptions = {
  allowAndDeny: [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ],
  // Kinds that cannot express a refusal: an answering client must cancel, never approve.
  allowOnly: [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
  ],
} as const;

function requestPermission(
  sessionId: string,
  toolCallId: string,
  name: string,
  args: Record<string, unknown>,
  options: readonly Record<string, string>[] = permissionOptions.allowAndDeny
): Promise<string> {
  const id = permissionRequestId++;
  write({
    id,
    method: 'session/request_permission',
    params: {
      sessionId,
      toolCall: { toolCallId, name, args },
      options: [...options],
    },
  });
  return new Promise(resolve => pendingPermissions.set(id, resolve));
}

async function handlePrompt(
  id: number | string,
  sessionId: string,
  promptText: string
): Promise<void> {
  if (promptText === 'fail-auth') {
    write({ id, error: { code: -32000, message: 'Authentication required (token expired)' } });
    return;
  }
  if (promptText === 'fail-crash') {
    process.stderr.write('fatal fake agy crash\n');
    process.exit(1);
  }
  if (promptText === 'cancel-me') {
    sendUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'slow_call',
      name: 'run_command',
      title: 'sleep 60',
      status: 'in_progress',
    });
    await new Promise<void>(resolve => {
      cancelResolve = resolve;
      if (cancelled) resolve();
    });
    write({ id, result: { stopReason: 'cancelled', usage: { inputTokens: 10, outputTokens: 0 } } });
    return;
  }
  if (promptText === 'tool-turn') {
    sendUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_done',
      name: 'read_file',
      title: 'README.md',
      rawInput: { Path: 'README.md' },
      status: 'in_progress',
    });
    sendUpdate(sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_done',
      status: 'completed',
      rawOutput: { output: '# Archon' },
    });
    sendUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_interrupted',
      name: 'run_command',
      title: 'npm test',
      rawInput: { CommandLine: 'npm test' },
      status: 'in_progress',
    });
    sendUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Tool turn finished.' },
    });
    write({
      id,
      result: {
        stopReason: 'end_turn',
        usage: { inputTokens: 50, outputTokens: 12, cachedReadTokens: 10, totalTokens: 62 },
      },
    });
    return;
  }
  if (promptText === 'permission-turn' || promptText === 'permission-turn-allow-only') {
    const args = { CommandLine: 'echo permitted' };
    sendUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'permission_call',
      name: 'run_command',
      rawInput: args,
      status: 'in_progress',
    });
    const optionId = await requestPermission(
      sessionId,
      'permission_call',
      'run_command',
      args,
      promptText === 'permission-turn-allow-only'
        ? permissionOptions.allowOnly
        : permissionOptions.allowAndDeny
    );
    // A cancelled answer resolves with no option id, which the fixture treats as a refusal.
    const denied = optionId !== 'allow' && optionId !== 'always';
    sendUpdate(sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'permission_call',
      status: denied ? 'failed' : 'completed',
      rawOutput: { output: denied ? '' : 'permitted' },
    });
    sendUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: denied ? 'Permission denied.' : 'Tool ran.' },
    });
    write({
      id,
      result: {
        stopReason: 'end_turn',
        usage: { inputTokens: 30, outputTokens: 8, totalTokens: 38 },
      },
    });
    return;
  }
  if (promptText === 'quota-turn') {
    // The real CLI answers an exhausted subscription window as ordinary assistant text and
    // completes the turn normally; this is the shape the provider has to classify.
    // The real reply, verbatim from run e02474ea: the notice on a countdown, one chunk each.
    const notices = ['2m34s', '2m32s', '2m31s', '2m29s'].map(
      reset =>
        `\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. ` +
        `Resets in ${reset}.\n`
    );
    for (const chunk of notices) {
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: chunk },
      });
    }
    write({ id, result: { stopReason: 'end_turn' } });
    return;
  }
  if (promptText === 'quota-turn-no-reset') {
    sendUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Individual quota reached. Upgrade to continue.' },
    });
    write({ id, result: { stopReason: 'end_turn' } });
    return;
  }
  if (promptText === 'hook-turn') {
    const decision = runPreToolHooks('run_command', { CommandLine: 'rm -rf tmp' });
    sendUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'hook_call_1',
      name: 'run_command',
      rawInput: { CommandLine: 'rm -rf tmp' },
      status: 'in_progress',
    });
    sendUpdate(sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'hook_call_1',
      status: decision.denied ? 'failed' : 'completed',
      rawOutput: { output: decision.denied ? (decision.reason ?? 'denied') : 'ok' },
    });
    sendUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: decision.denied ? 'Hook denied tool.' : 'Tool ran.' },
    });
    write({
      id,
      result: {
        stopReason: 'end_turn',
        usage: { inputTokens: 30, outputTokens: 8, totalTokens: 38 },
      },
    });
    return;
  }

  const reply = promptText.includes('Schema:')
    ? '{"answer":"ok","count":2}'
    : lastSystemAppend
      ? `sys:${lastSystemAppend}|reply:${promptText}`
      : `echo:${promptText}`;
  sendUpdate(sessionId, {
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'thinking...' },
  });
  sendUpdate(sessionId, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: reply },
  });
  write({
    id,
    result: {
      stopReason: 'end_turn',
      usage: { inputTokens: 20, outputTokens: 5, cachedReadTokens: 4, totalTokens: 25 },
    },
  });
}

function handleSessionNew(id: number | string, params: Record<string, unknown> | undefined): void {
  if (authMode === 'none') {
    write({ id, error: { code: -32000, message: 'Authentication required' } });
    return;
  }
  const meta = params?._meta as
    | { antigravity?: { systemPrompt?: { append?: string } } }
    | undefined;
  lastSystemAppend = meta?.antigravity?.systemPrompt?.append ?? '';
  const sessionId = `fake-session-${String(++sessionCounter)}`;
  knownSessions.add(sessionId);
  write({
    id,
    result: {
      sessionId,
      models: { availableModels, currentModelId: 'gemini-3.8-flash-medium' },
      configOptions,
    },
  });
}

function handleSessionResume(
  id: number | string,
  params: Record<string, unknown> | undefined
): void {
  const requested = String(params?.sessionId ?? '');
  if (!knownSessions.has(requested)) {
    write({ id, error: { code: -32603, message: `Session not found: ${requested}` } });
    return;
  }
  write({
    id,
    result: {
      sessionId: requested,
      models: { availableModels, currentModelId: 'gemini-3.8-flash-medium' },
      configOptions,
    },
  });
}

function handleRpcRequest(
  id: number | string,
  method: string | undefined,
  params: Record<string, unknown> | undefined
): void {
  switch (method) {
    case 'initialize':
      write({
        id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'Fake Antigravity ACP', version: '1.5.14-test' },
          agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
        },
      });
      return;
    case 'session/list':
      write(
        authMode === 'none'
          ? { id, error: { code: -32000, message: 'Authentication required' } }
          : { id, result: { sessions: [] } }
      );
      return;
    case 'session/new':
      handleSessionNew(id, params);
      return;
    case 'session/resume':
      handleSessionResume(id, params);
      return;
    case 'session/set_model':
      write(
        params?.modelId === 'bad-model'
          ? { id, error: { code: -32602, message: 'Unknown model: bad-model' } }
          : { id, result: {} }
      );
      return;
    case 'session/set_config_option':
      write({ id, result: { configOptions } });
      return;
    case 'session/prompt': {
      const sessionId = String(params?.sessionId ?? '');
      const blocks = (params?.prompt as { text?: string }[] | undefined) ?? [];
      void handlePrompt(id, sessionId, blocks.map(b => b.text ?? '').join('\n'));
      return;
    }
    default:
      write({ id, error: { code: -32601, message: `Unknown method: ${String(method)}` } });
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed) as RpcMessage;
  if (msg.method === 'session/cancel') {
    cancelled = true;
    cancelResolve?.();
    return;
  }
  if (msg.method === 'session/close' || msg.id === undefined) return;
  if (msg.method === undefined) {
    const settle = pendingPermissions.get(Number(msg.id));
    if (settle) {
      pendingPermissions.delete(Number(msg.id));
      const result = msg.result as
        | { outcome?: { outcome?: string; optionId?: string } }
        | undefined;
      settle(result?.outcome?.optionId ?? 'deny');
    }
    return;
  }
  handleRpcRequest(msg.id, msg.method, msg.params);
});
