import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { evaluateToolAccess, type HookPolicy } from './hook-eval';

export const ACP_AUTH_REQUIRED_CODE = -32000;
export const ACP_INVALID_PARAMS_CODE = -32602;

export class AgyRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown
  ) {
    super(message);
    this.name = 'AgyRpcError';
  }
}

export class AgyProcessExitedError extends Error {
  constructor(
    readonly exitCode: number | null,
    readonly signal: NodeJS.Signals | null,
    readonly stderrTail: string,
    readonly spawnCode?: string
  ) {
    const summary = AgyProcessExitedError.formatSummary(exitCode, signal, spawnCode);
    super(`${summary}${stderrTail ? `: ${stderrTail}` : ''}`);
    this.name = 'AgyProcessExitedError';
  }

  /** Exit detail without raw stderr, safe for diagnostics and credential checks. */
  get safeSummary(): string {
    return AgyProcessExitedError.formatSummary(this.exitCode, this.signal, this.spawnCode);
  }

  private static formatSummary(
    exitCode: number | null,
    signal: NodeJS.Signals | null,
    spawnCode?: string
  ): string {
    return spawnCode
      ? `agy acp spawn failed (${spawnCode})`
      : `agy acp exited (${signal ?? String(exitCode)})`;
  }
}

export interface AcpSpawnOptions {
  binaryPath: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export type AcpSpawner = (options: AcpSpawnOptions) => ChildProcessWithoutNullStreams;

export const defaultAcpSpawner: AcpSpawner = ({ binaryPath, args, cwd, env }) =>
  spawn(binaryPath, [...args], {
    cwd,
    env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

export interface AcpClientOptions {
  onNotification?: (method: string, params: unknown) => void;
  toolPolicy?: Pick<HookPolicy, 'allowedTools' | 'deniedTools'>;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface PermissionOption {
  optionId: string;
  kind?: string;
}

interface PermissionRequestParams {
  toolCall?: { name?: string; rawInput?: Record<string, unknown>; args?: Record<string, unknown> };
  options?: PermissionOption[];
}

const MAX_STDERR_TAIL = 2048;

/**
 * Answer a permission request from the node's tool policy. ACP gives each option a
 * `kind`, so the decision reads the kind and never a position: falling back to an
 * arbitrary option could select `allow_always` for a call the node denied. When the
 * offered kinds cannot express the decision, the answer is `cancelled`, which refuses
 * the call — an unusable option list must not widen what a node may run.
 */
function choosePermissionOption(
  params: PermissionRequestParams,
  policy: Pick<HookPolicy, 'allowedTools' | 'deniedTools'> | undefined
): string | undefined {
  const options = params.options ?? [];
  const toolName = params.toolCall?.name ?? '';
  const args = params.toolCall?.rawInput ?? params.toolCall?.args;
  const decision = policy ? evaluateToolAccess(policy, toolName, args) : { allowed: true };
  const kinds = decision.allowed
    ? (['allow_once', 'allow_always'] as const)
    : (['reject_once', 'reject_always'] as const);
  for (const kind of kinds) {
    const match = options.find(option => option.kind === kind);
    if (match) return match.optionId;
  }
  return undefined;
}

/**
 * Stdio JSON-RPC 2.0 client for `agy acp --stdio`.
 */
export class AcpClient {
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private stderrTail = '';
  private exited = false;
  private exitError: AgyProcessExitedError | undefined;
  private readonly closedPromise: Promise<void>;
  private readonly rl: ReturnType<typeof createInterface>;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly options: AcpClientOptions = {}
  ) {
    let resolveClosed!: () => void;
    this.closedPromise = new Promise(resolve => {
      resolveClosed = resolve;
    });

    child.once('close', (code, signal) => {
      this.exited = true;
      this.exitError ??= new AgyProcessExitedError(code, signal, this.stderrTail.trim());
      this.rejectAllPending(this.exitError);
      resolveClosed();
    });

    child.on('error', err => {
      const code = (err as NodeJS.ErrnoException).code;
      this.exited = true;
      this.exitError = new AgyProcessExitedError(null, null, err.message, code);
      this.rejectAllPending(this.exitError);
      // Spawn errors (e.g. ENOENT) may never emit 'close'; resolve so close() never hangs.
      resolveClosed();
    });

    child.stdin.on('error', () => {
      /* Pipe errors are surfaced through pending request rejection or process exit. */
    });

    child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-MAX_STDERR_TAIL);
    });

    this.rl = createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
    this.rl.on('line', line => {
      this.handleLine(line);
    });
  }

  private rejectAllPending(error: Error): void {
    for (const [, req] of this.pending) req.reject(error);
    this.pending.clear();
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    const hasId = typeof message.id === 'number' || typeof message.id === 'string';
    const hasMethod = typeof message.method === 'string';
    if (hasId && hasMethod) {
      this.handleServerRequest(
        message.id as number | string,
        message.method as string,
        message.params
      );
      return;
    }
    if (hasId) {
      this.handleResponse(message);
      return;
    }
    if (hasMethod) {
      this.options.onNotification?.(message.method as string, message.params);
    }
  }

  private handleResponse(message: Record<string, unknown>): void {
    if (typeof message.id !== 'number') return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);

    if (message.error && typeof message.error === 'object') {
      const err = message.error as { code?: unknown; message?: unknown; data?: unknown };
      pending.reject(
        new AgyRpcError(
          typeof err.code === 'number' ? err.code : -32603,
          typeof err.message === 'string' ? err.message : 'ACP JSON-RPC error',
          err.data
        )
      );
      return;
    }
    pending.resolve(message.result);
  }

  private handleServerRequest(id: number | string, method: string, params: unknown): void {
    if (method === 'session/request_permission') {
      const optionId = choosePermissionOption(
        (params ?? {}) as PermissionRequestParams,
        this.options.toolPolicy
      );
      const outcome = optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' };
      this.writeJson({ jsonrpc: '2.0', id, result: { outcome } });
      return;
    }
    this.writeJson({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Unsupported client RPC method: ${method}` },
    });
  }

  private writeJson(payload: Record<string, unknown>): void {
    if (this.exited || this.child.stdin.destroyed) return;
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  request<T = unknown>(method: string, params: unknown, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
    }
    if (this.exited) {
      return Promise.reject(
        this.exitError ?? new AgyProcessExitedError(null, null, this.stderrTail.trim())
      );
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        this.pending.delete(id);
        reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: value => {
          signal?.removeEventListener('abort', onAbort);
          resolve(value as T);
        },
        reject: err => {
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
      });
      this.writeJson({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.writeJson({ jsonrpc: '2.0', method, params });
  }

  async close(graceMs = 1500): Promise<void> {
    this.rl.close();
    if (this.exited) {
      await this.closedPromise;
      return;
    }
    this.child.stdin.end();
    const timer = setTimeout(() => {
      if (!this.exited) this.child.kill('SIGTERM');
    }, graceMs);
    const hardTimer = setTimeout(() => {
      if (!this.exited) this.child.kill('SIGKILL');
    }, graceMs + 1000);
    try {
      await this.closedPromise;
    } finally {
      clearTimeout(timer);
      clearTimeout(hardTimer);
    }
  }
}
