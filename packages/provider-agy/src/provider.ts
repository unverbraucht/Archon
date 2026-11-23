import { tmpdir } from 'node:os';
import {
  buildProviderSubprocessEnv,
  clampEffort,
  type CredentialStatus,
  type IAgentProvider,
  type MessageChunk,
  type ProviderCapabilities,
  type ProviderDiagnostics,
  type ProviderEvent,
  type ProviderFailureClass,
  type ProviderModelList,
  type ResultChunk,
  type SendQueryOptions,
} from '@archon/provider-contract';
import { createLogger } from '@archon/paths';
import {
  ACP_AUTH_REQUIRED_CODE,
  ACP_INVALID_PARAMS_CODE,
  AcpClient,
  AgyProcessExitedError,
  AgyRpcError,
  defaultAcpSpawner,
  type AcpSpawner,
} from './acp-client';
import { resolveAgyBinary } from './binary';
import { AGY_CAPABILITIES, AGY_EFFORTS, type AgyMode } from './capabilities';
import { parseAgyConfig, type AgyProviderDefaults } from './config';
import { AgyClassifiedError, failureClassOfThrown, failureResult } from './errors';
import { readQuotaNotice } from './quota-notice';
import { drainHookAuditEvents, prepareTurnHooks, type PreparedTurnHooks } from './hooks';
import { AcpStreamMapper, mapAcpStopReason, mapAcpUsage, type AcpUsage } from './stream-mapper';
import { augmentPromptForJsonSchema, tryParseStructuredOutput } from './structured-output';

/** Lazy so a test can install its own logger before the first notice arrives. */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('provider.agy');
  return cachedLog;
}

interface AcpInitializeResult {
  agentInfo?: { name?: string; version?: string };
}

interface AcpModelEntry {
  modelId: string;
  name?: string;
}

interface AcpConfigOption {
  id: string;
  currentValue?: string;
  options?: { value: string; name?: string }[];
}

interface AcpSessionResult {
  sessionId: string;
  models?: { availableModels?: AcpModelEntry[]; currentModelId?: string };
  configOptions?: AcpConfigOption[];
}

interface AcpPromptResult {
  stopReason?: unknown;
  usage?: AcpUsage;
}

function buildAcpArgs(config: AgyProviderDefaults, hookDir: string | undefined): string[] {
  // Permission requests stay on unless the operator opts out: the ACP client answers them
  // from the node's tool policy, so `allowed_tools` / `denied_tools` are enforced twice,
  // natively and through the hook below. `skipPermissions` removes the native channel
  // because the CLI then asks nothing; the hook is written either way, so the policy still
  // applies — and the CLI honours a hook denial even with the flag set.
  const args = ['acp', '--stdio'];
  if (config.skipPermissions === true) args.push('--dangerously-skip-permissions');
  if (config.includeDefaultCustomizations === false) {
    args.push('--include-default-customizations=false');
  }
  if (config.sandbox === true) args.push('--sandbox');
  if (config.agent) args.push('--agent', config.agent);
  for (const dir of config.additionalDirectories ?? []) {
    args.push('--add-dir', dir);
  }
  if (hookDir) args.push('--add-dir', hookDir);
  return args;
}

function resolveSystemPromptAppend(options: SendQueryOptions | undefined): string | undefined {
  const explicit = options?.systemPrompt ?? options?.nodeConfig?.systemPrompt;
  const chosen = explicit ?? options?.appendSystemPrompt;
  if (Array.isArray(chosen)) {
    const joined = chosen.filter(part => part.length > 0).join('\n');
    return joined.length > 0 ? joined : undefined;
  }
  return typeof chosen === 'string' && chosen.length > 0 ? chosen : undefined;
}

function classifyError(error: unknown): {
  failureClass: ProviderFailureClass;
  subtype: string;
  evidence: string;
  resetAt?: string;
} {
  if (error instanceof AgyClassifiedError) {
    return {
      failureClass: error.failureClass,
      subtype: error.errorSubtype,
      evidence: error.message,
    };
  }
  if (error instanceof AgyRpcError) {
    if (error.code === ACP_AUTH_REQUIRED_CODE) {
      return { failureClass: 'auth', subtype: 'agy_auth_required', evidence: error.message };
    }
    if (error.code === ACP_INVALID_PARAMS_CODE) {
      return {
        failureClass: 'misconfigured',
        subtype: 'agy_invalid_params',
        evidence: error.message,
      };
    }
    // A quota notice can also arrive as the RPC error itself rather than as assistant text.
    const quota = readQuotaNotice(error.message, new Date());
    if (quota) {
      return {
        failureClass: quota.class,
        subtype: 'agy_quota_exhausted',
        evidence: quota.evidence,
        ...(quota.resetAt !== undefined ? { resetAt: quota.resetAt } : {}),
      };
    }
    return {
      failureClass: 'unknown',
      subtype: `agy_rpc_${String(error.code)}`,
      evidence: error.message,
    };
  }
  if (error instanceof AgyProcessExitedError) {
    if (error.spawnCode === 'ENOENT' || error.spawnCode === 'EACCES') {
      return {
        failureClass: 'misconfigured',
        subtype: 'agy_binary_spawn_failed',
        evidence: error.message,
      };
    }
    return { failureClass: 'transient', subtype: 'agy_process_exited', evidence: error.message };
  }
  return {
    failureClass: failureClassOfThrown(error),
    subtype: 'agy_query_failed',
    evidence: error instanceof Error ? error.message : String(error),
  };
}

class EventQueue {
  private readonly items: MessageChunk[] = [];
  private waiter: (() => void) | undefined;
  private ended = false;

  push(...chunks: MessageChunk[]): void {
    if (chunks.length === 0) return;
    this.items.push(...chunks);
    const wake = this.waiter;
    this.waiter = undefined;
    wake?.();
  }

  finish(): void {
    this.ended = true;
    const wake = this.waiter;
    this.waiter = undefined;
    wake?.();
  }

  async *drain(): AsyncGenerator<MessageChunk> {
    while (true) {
      while (this.items.length > 0) {
        const next = this.items.shift();
        if (next) yield next;
      }
      if (this.ended) return;
      await new Promise<void>(resolve => {
        this.waiter = resolve;
      });
    }
  }
}

interface AcpConfigOptionResponse {
  configOptions?: AcpConfigOption[];
}

function resolveModelFromConfigOptions(
  configOptions: readonly AcpConfigOption[] | undefined,
  availableModels: readonly AcpModelEntry[] | undefined
): string | undefined {
  const family = configOptions?.find(opt => opt.id === 'model')?.currentValue;
  if (!family) return undefined;
  const effort = configOptions?.find(opt => opt.id === 'thought_level')?.currentValue;
  if (effort && availableModels?.some(entry => entry.modelId === `${family}-${effort}`)) {
    return `${family}-${effort}`;
  }
  return family;
}

async function applySessionConfiguration(
  client: AcpClient,
  session: AcpSessionResult,
  config: AgyProviderDefaults,
  options: SendQueryOptions | undefined,
  signal: AbortSignal | undefined
): Promise<string | undefined> {
  const availableModels = session.models?.availableModels;
  let resolvedModel = session.models?.currentModelId;
  const requestedModel = options?.model?.trim() || config.model;
  if (requestedModel) {
    resolvedModel = await applyModelSelection(client, session, requestedModel, signal);
  }

  const declaredEffort = options?.nodeConfig?.effort ?? config.effort;
  if (declaredEffort !== undefined) {
    const clamped = clampEffort(declaredEffort, AGY_EFFORTS);
    if (clamped) {
      const response = await client.request<AcpConfigOptionResponse | undefined>(
        'session/set_config_option',
        { sessionId: session.sessionId, configId: 'thought_level', value: clamped },
        signal
      );
      resolvedModel =
        resolveModelFromConfigOptions(response?.configOptions, availableModels) ?? resolvedModel;
    }
  }

  const mode: AgyMode | undefined = config.mode;
  if (mode) {
    await client.request(
      'session/set_config_option',
      { sessionId: session.sessionId, configId: 'mode', value: mode },
      signal
    );
  }
  return resolvedModel;
}

async function applyModelSelection(
  client: AcpClient,
  session: AcpSessionResult,
  requestedModel: string,
  signal: AbortSignal | undefined
): Promise<string | undefined> {
  const availableModels = session.models?.availableModels;
  const modelOption = session.configOptions?.find(opt => opt.id === 'model');
  const isFamilyOption = modelOption?.options?.some(opt => opt.value === requestedModel) ?? false;
  try {
    if (isFamilyOption) {
      const response = await client.request<AcpConfigOptionResponse | undefined>(
        'session/set_config_option',
        { sessionId: session.sessionId, configId: 'model', value: requestedModel },
        signal
      );
      return resolveModelFromConfigOptions(response?.configOptions, availableModels);
    }
    await client.request(
      'session/set_model',
      { sessionId: session.sessionId, modelId: requestedModel },
      signal
    );
    // Only report resolvedModel when backed by the server's advertised model list, never echo an unknown alias.
    return availableModels?.find(entry => entry.modelId === requestedModel)?.modelId;
  } catch (error) {
    if (error instanceof AgyRpcError) {
      throw new AgyClassifiedError(
        'misconfigured',
        `Antigravity rejected model '${requestedModel}': ${error.message}`,
        'agy_invalid_model'
      );
    }
    throw error;
  }
}

function safeDiagnosticDetail(error: unknown): string {
  if (error instanceof AgyProcessExitedError) return error.safeSummary;
  if (error instanceof AgyRpcError) return `ACP RPC error ${String(error.code)}`;
  if (error instanceof AgyClassifiedError) return error.errorSubtype;
  return 'unexpected provider check error';
}

export class AgyProvider implements IAgentProvider {
  constructor(
    private readonly spawner: AcpSpawner = defaultAcpSpawner,
    private readonly selfEntryPath?: string
  ) {}

  getType(): string {
    return 'agy';
  }

  getCapabilities(): ProviderCapabilities {
    return AGY_CAPABILITIES;
  }

  async checkCredential(
    request: Parameters<IAgentProvider['checkCredential']>[0]
  ): Promise<CredentialStatus> {
    if (request.execContext?.kind === 'container') {
      return { state: 'not_checked', source: 'native' };
    }
    const config = parseAgyConfig(request.assistantConfig ?? {});
    const env = buildProviderSubprocessEnv({ env: request.env, execContext: request.execContext });
    let binaryPath: string;
    try {
      binaryPath = resolveAgyBinary(config.agyBinaryPath, env).path;
    } catch {
      return {
        state: 'check_failed',
        source: 'native',
        evidence: 'Antigravity CLI (`agy`) not found.',
      };
    }

    const client = new AcpClient(
      this.spawner({
        binaryPath,
        args: ['acp', '--stdio'],
        cwd: request.cwd ?? tmpdir(),
        env,
      })
    );
    try {
      await client.request(
        'initialize',
        { protocolVersion: 1, clientCapabilities: {} },
        request.signal
      );
      await client.request('session/list', { cwd: request.cwd ?? tmpdir() }, request.signal);
      return { state: 'usable', source: 'native' };
    } catch (error) {
      request.signal.throwIfAborted();
      if (error instanceof AgyRpcError && error.code === ACP_AUTH_REQUIRED_CODE) {
        return { state: 'not_connected', source: 'native' };
      }
      return {
        state: 'check_failed',
        source: 'native',
        evidence: safeDiagnosticDetail(error),
      };
    } finally {
      await client.close();
    }
  }

  async diagnose(
    request: Parameters<NonNullable<IAgentProvider['diagnose']>>[0]
  ): Promise<ProviderDiagnostics> {
    const config = parseAgyConfig(request.assistantConfig ?? {});
    let binary: { path: string; source: string };
    try {
      binary = resolveAgyBinary(config.agyBinaryPath, process.env);
    } catch (error) {
      return {
        checks: [
          {
            id: 'agy-binary',
            label: 'Antigravity CLI',
            status: 'fail',
            message: error instanceof Error ? error.message : 'agy binary not found',
            remedy: 'Install Antigravity CLI (`agy`) or set assistants.agy.agyBinaryPath.',
          },
        ],
      };
    }

    const client = new AcpClient(
      this.spawner({
        binaryPath: binary.path,
        args: ['acp', '--stdio'],
        cwd: tmpdir(),
        env: process.env,
      })
    );
    try {
      const init = await client.request<AcpInitializeResult>(
        'initialize',
        { protocolVersion: 1, clientCapabilities: {} },
        request.signal
      );
      const version = init.agentInfo?.version ? ` v${init.agentInfo.version}` : '';
      const binaryCheck = {
        id: 'agy-binary',
        label: 'Antigravity CLI',
        status: 'ok' as const,
        message: `${binary.path} (via ${binary.source}, ACP${version})`,
      };
      const authCheck = await checkDiagnoseAuth(client, request.signal);
      return { checks: [binaryCheck, authCheck] };
    } catch (error) {
      request.signal.throwIfAborted();
      return {
        checks: [
          {
            id: 'agy-binary',
            label: 'Antigravity CLI',
            status: 'fail',
            message: `agy ACP handshake failed: ${safeDiagnosticDetail(error)}`,
            remedy: 'Ensure `agy acp --stdio` works in your environment.',
          },
        ],
      };
    } finally {
      await client.close();
    }
  }

  async listModels(
    request: Parameters<NonNullable<IAgentProvider['listModels']>>[0]
  ): Promise<ProviderModelList> {
    const binary = resolveAgyBinary(undefined, process.env);
    const client = new AcpClient(
      this.spawner({
        binaryPath: binary.path,
        args: ['acp', '--stdio'],
        cwd: tmpdir(),
        env: process.env,
      })
    );
    try {
      await client.request(
        'initialize',
        { protocolVersion: 1, clientCapabilities: {} },
        request.signal
      );
      const session = await client.request<AcpSessionResult>(
        'session/new',
        { cwd: tmpdir(), mcpServers: [] },
        request.signal
      );
      const models = (session.models?.availableModels ?? []).map(entry => ({
        id: entry.modelId,
        ...(entry.name ? { label: entry.name } : {}),
      }));
      client.notify('session/close', { sessionId: session.sessionId });
      return { models };
    } finally {
      await client.close();
    }
  }

  async *sendQuery(
    prompt: string,
    cwd: string,
    resumeSessionId?: string,
    options?: SendQueryOptions
  ): AsyncGenerator<MessageChunk> {
    let resultReported = false;
    try {
      for await (const chunk of this.streamTurn(prompt, cwd, resumeSessionId, options)) {
        if (chunk.type === 'result') resultReported = true;
        yield chunk;
      }
    } catch (error) {
      if (options?.abortSignal?.aborted === true) throw error;
      if (!resultReported) {
        const classified = classifyError(error);
        yield failureResult(
          classified.failureClass,
          classified.subtype,
          classified.evidence,
          classified.resetAt
        );
      }
    }
    yield { type: 'settled' };
  }

  private async *streamTurn(
    prompt: string,
    cwd: string,
    resumeSessionId: string | undefined,
    options: SendQueryOptions | undefined
  ): AsyncGenerator<MessageChunk> {
    const signal = options?.abortSignal;
    signal?.throwIfAborted();
    if (options?.execContext?.kind === 'container') {
      throw new AgyClassifiedError(
        'misconfigured',
        'Antigravity (agy) provider does not support container execution.',
        'agy_container_unsupported'
      );
    }

    const config = parseAgyConfig(options?.assistantConfig ?? {});
    const env = buildProviderSubprocessEnv(options);
    const binary = resolveAgyBinary(config.agyBinaryPath, env);
    const { prepared: turnHooks, warnings } = await prepareTurnHooks(
      options?.nodeConfig,
      this.selfEntryPath
    );

    let client: AcpClient | undefined;
    let activeSessionId: string | undefined;
    const onAbort = (): void => {
      if (activeSessionId && client) {
        client.notify('session/cancel', { sessionId: activeSessionId });
      }
    };
    const mapper = new AcpStreamMapper();

    try {
      for (const warning of warnings) {
        yield { type: 'warning', ...warning };
      }

      const args = buildAcpArgs(config, turnHooks?.dir);
      const queue = new EventQueue();
      let seenHookLines = 0;

      const flushHooks = (): void => {
        if (!turnHooks) return;
        const drained = drainHookAuditEvents(turnHooks.eventLogPath, seenHookLines);
        seenHookLines = drained.seenLines;
        queue.push(...drained.events);
      };

      client = new AcpClient(this.spawner({ binaryPath: binary.path, args, cwd, env }), {
        toolPolicy: options?.nodeConfig
          ? {
              allowedTools: options.nodeConfig.allowed_tools,
              deniedTools: options.nodeConfig.denied_tools,
            }
          : undefined,
        onNotification: (method, params) => {
          if (method !== 'session/update') return;
          const events = mapper.handleUpdate(params);
          queue.push(...events);
          if (
            events.some(event => event.type === 'tool_call' || event.type === 'tool_call_update')
          ) {
            flushHooks();
          }
        },
      });
      signal?.addEventListener('abort', onAbort, { once: true });

      await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} }, signal);
      const { session, resumed, preWarnings } = await openSession(
        client,
        cwd,
        resumeSessionId,
        options,
        signal
      );
      activeSessionId = session.sessionId;
      for (const warning of preWarnings) yield warning;

      const resolvedModel = await applySessionConfiguration(
        client,
        session,
        config,
        options,
        signal
      );
      const outputSchema =
        options?.outputFormat?.type === 'json_schema'
          ? options.outputFormat.schema
          : options?.nodeConfig?.output_format;
      const effectivePrompt = outputSchema
        ? augmentPromptForJsonSchema(prompt, outputSchema)
        : prompt;

      const promptPromise = client
        .request<AcpPromptResult>(
          'session/prompt',
          { sessionId: session.sessionId, prompt: [{ type: 'text', text: effectivePrompt }] },
          signal
        )
        .finally(() => {
          flushHooks();
          queue.finish();
        });
      promptPromise.catch(() => {
        /* Rethrown below once the event queue drains. */
      });

      for await (const chunk of queue.drain()) {
        yield chunk;
      }

      const promptResult = await promptPromise;
      flushHooks();
      for (const tail of mapper.finalize()) yield tail;

      yield buildSuccessResult({
        sessionId: session.sessionId,
        replyText: mapper.accumulatedReply,
        promptResult,
        resolvedModel,
        outputSchema,
        resumed,
      });
    } catch (error) {
      for (const tail of mapper.finalize()) yield tail;
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      await client?.close();
      await turnHooks?.cleanup();
    }
  }
}

async function openSession(
  client: AcpClient,
  cwd: string,
  resumeSessionId: string | undefined,
  options: SendQueryOptions | undefined,
  signal: AbortSignal | undefined
): Promise<{
  session: AcpSessionResult;
  resumed: boolean | undefined;
  preWarnings: Extract<ProviderEvent, { type: 'warning' }>[];
}> {
  const preWarnings: Extract<ProviderEvent, { type: 'warning' }>[] = [];
  const systemAppend = resolveSystemPromptAppend(options);
  const newParams = {
    cwd,
    mcpServers: [] as never[],
    ...(systemAppend ? { _meta: { antigravity: { systemPrompt: { append: systemAppend } } } } : {}),
  };

  if (resumeSessionId && options?.forkSession === true) {
    preWarnings.push({
      type: 'warning',
      code: 'agy.fork_unsupported',
      message:
        'Antigravity ACP does not support immutable session forking; starting a fresh session to keep retries safe.',
    });
    const session = await client.request<AcpSessionResult>('session/new', newParams, signal);
    return { session, resumed: false, preWarnings };
  }

  if (resumeSessionId) {
    try {
      const session = await client.request<AcpSessionResult>(
        'session/resume',
        { sessionId: resumeSessionId, cwd, mcpServers: [] },
        signal
      );
      return { session, resumed: true, preWarnings };
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof AgyRpcError) || error.code === ACP_AUTH_REQUIRED_CODE) throw error;
      preWarnings.push({
        type: 'warning',
        code: 'agy.resume_failed',
        message: 'Could not resume Antigravity session — starting a fresh conversation.',
      });
      const session = await client.request<AcpSessionResult>('session/new', newParams, signal);
      return { session, resumed: false, preWarnings };
    }
  }

  const session = await client.request<AcpSessionResult>('session/new', newParams, signal);
  return { session, resumed: undefined, preWarnings };
}

async function checkDiagnoseAuth(
  client: AcpClient,
  signal: AbortSignal
): Promise<ProviderDiagnostics['checks'][number]> {
  try {
    await client.request('session/list', { cwd: tmpdir() }, signal);
    return {
      id: 'agy-auth',
      label: 'Antigravity authentication',
      status: 'ok',
      message: 'authenticated',
    };
  } catch (authError) {
    signal.throwIfAborted();
    const isAuthMissing =
      authError instanceof AgyRpcError && authError.code === ACP_AUTH_REQUIRED_CODE;
    return {
      id: 'agy-auth',
      label: 'Antigravity authentication',
      status: isAuthMissing ? 'fail' : 'warn',
      message: isAuthMissing ? 'not authenticated' : 'could not verify authentication',
      remedy: 'Run `agy` or `agy acp --login` to authenticate.',
    };
  }
}

function buildSuccessResult(input: {
  sessionId: string;
  replyText: string;
  promptResult: AcpPromptResult;
  resolvedModel: string | undefined;
  outputSchema: Record<string, unknown> | undefined;
  resumed: boolean | undefined;
}): ResultChunk {
  const tokens = mapAcpUsage(input.promptResult.usage);
  const stopReason = mapAcpStopReason(input.promptResult.stopReason);
  const structuredOutput = input.outputSchema
    ? tryParseStructuredOutput(input.replyText)
    : undefined;
  // Only a turn that produced no structured output can be reporting its own limit: validated
  // JSON means the provider answered the question, whatever its reply also mentions.
  if (structuredOutput === undefined) {
    const quota = readQuotaNotice(input.replyText, new Date());
    if (quota) {
      getLog().warn(
        { resetAt: quota.resetAt, sessionId: input.sessionId },
        'provider.agy_quota_notice'
      );
      return failureResult(quota.class, 'agy_quota_exhausted', quota.evidence, quota.resetAt);
    }
  }
  return {
    type: 'result',
    sessionId: input.sessionId,
    ...(input.replyText.length > 0 ? { text: input.replyText } : {}),
    ...(tokens ? { tokens } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(input.resolvedModel ? { resolvedModel: { id: input.resolvedModel } } : {}),
    ...(structuredOutput !== undefined ? { structuredOutput } : {}),
    ...(input.resumed !== undefined ? { resumed: input.resumed } : {}),
  };
}

export type { PreparedTurnHooks };
