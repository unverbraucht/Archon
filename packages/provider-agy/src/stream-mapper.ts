import {
  providerStopReasonSchema,
  truncateToolOutput,
  type ProviderEvent,
  type ProviderStopReason,
  type TokenUsage,
} from '@archon/provider-contract';

export interface AcpUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

interface AcpSessionUpdate {
  sessionUpdate?: string;
  content?: unknown;
  toolCallId?: string;
  name?: string;
  title?: string;
  status?: string;
  rawInput?: unknown;
  args?: unknown;
  rawOutput?: unknown;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(extractTextFromContent).filter(Boolean).join('\n');
  }
  if (content && typeof content === 'object') {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    if (obj.content !== undefined) return extractTextFromContent(obj.content);
  }
  return '';
}

function extractToolOutput(update: AcpSessionUpdate): string | undefined {
  const fromContent = extractTextFromContent(update.content);
  if (fromContent.length > 0) return fromContent;
  if (typeof update.rawOutput === 'string' && update.rawOutput.length > 0) return update.rawOutput;
  if (update.rawOutput && typeof update.rawOutput === 'object') {
    const raw = update.rawOutput as Record<string, unknown>;
    if (typeof raw.output === 'string' && raw.output.length > 0) return raw.output;
    if (typeof raw.error === 'string' && raw.error.length > 0) return raw.error;
    const serialized = JSON.stringify(update.rawOutput);
    if (serialized && serialized !== '{}' && serialized !== '{"output":""}') return serialized;
  }
  return undefined;
}

function mapTerminalToolStatus(
  status: string | undefined
): 'completed' | 'failed' | 'cancelled' | undefined {
  if (status === 'completed' || status === 'failed' || status === 'cancelled') return status;
  return undefined;
}

/** Map ACP `usage` object into Archon's `TokenUsage` contract. */
export function mapAcpUsage(usage: AcpUsage | undefined): TokenUsage | undefined {
  if (!usage) return undefined;
  const input = usage.inputTokens;
  const output = usage.outputTokens;
  if (typeof input !== 'number' || typeof output !== 'number') return undefined;
  if (!Number.isFinite(input) || !Number.isFinite(output)) return undefined;
  return {
    input,
    output,
    ...(typeof usage.cachedReadTokens === 'number' && Number.isFinite(usage.cachedReadTokens)
      ? { cacheRead: usage.cachedReadTokens }
      : {}),
    ...(typeof usage.cachedWriteTokens === 'number' && Number.isFinite(usage.cachedWriteTokens)
      ? { cacheWrite: usage.cachedWriteTokens }
      : {}),
    ...(typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens)
      ? { total: usage.totalTokens }
      : {}),
  };
}

/** Map ACP `stopReason` into Archon's `ProviderStopReason`, omitting unrecognized values. */
export function mapAcpStopReason(reason: unknown): ProviderStopReason | undefined {
  const parsed = providerStopReasonSchema.safeParse(reason);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Stateful translator from ACP `session/update` notifications to Archon `ProviderEvent`s.
 * Coalesces text/thought deltas into blocks and guarantees every `tool_call` is closed once.
 */
export class AcpStreamMapper {
  private messageBuffer = '';
  private thoughtBuffer = '';
  private fullReply = '';
  private readonly seenCalls = new Set<string>();
  private readonly openCalls = new Set<string>();

  get accumulatedReply(): string {
    return this.fullReply;
  }

  private flushMessage(): ProviderEvent[] {
    if (!this.messageBuffer) return [];
    const text = this.messageBuffer;
    this.messageBuffer = '';
    return [{ type: 'agent_message_chunk', text }];
  }

  private flushThought(): ProviderEvent[] {
    if (!this.thoughtBuffer) return [];
    const text = this.thoughtBuffer;
    this.thoughtBuffer = '';
    return [{ type: 'agent_thought_chunk', text }];
  }

  flushBuffers(): ProviderEvent[] {
    return [...this.flushThought(), ...this.flushMessage()];
  }

  handleUpdate(rawParams: unknown): ProviderEvent[] {
    if (!rawParams || typeof rawParams !== 'object') return [];
    const update = (rawParams as { update?: AcpSessionUpdate }).update;
    if (!update || typeof update !== 'object') return [];

    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        return this.handleMessageChunk(update);
      case 'agent_thought_chunk':
        return this.handleThoughtChunk(update);
      case 'tool_call':
        return this.handleToolCall(update);
      case 'tool_call_update':
        return this.handleToolCallUpdate(update);
      default:
        return [];
    }
  }

  private handleMessageChunk(update: AcpSessionUpdate): ProviderEvent[] {
    const text = extractTextFromContent(update.content);
    if (!text) return [];
    const events = this.flushThought();
    this.messageBuffer += text;
    this.fullReply += text;
    return events;
  }

  private handleThoughtChunk(update: AcpSessionUpdate): ProviderEvent[] {
    const text = extractTextFromContent(update.content);
    if (!text) return [];
    const events = this.flushMessage();
    this.thoughtBuffer += text;
    return events;
  }

  private ensureToolCallStarted(update: AcpSessionUpdate): ProviderEvent[] {
    const toolCallId = update.toolCallId;
    if (!toolCallId || this.seenCalls.has(toolCallId)) return [];
    this.seenCalls.add(toolCallId);
    this.openCalls.add(toolCallId);
    const rawInput = update.rawInput ?? update.args;
    const event: ProviderEvent = {
      type: 'tool_call',
      toolCallId,
      name: update.name || 'tool',
      ...(update.title ? { title: update.title } : {}),
      ...(rawInput !== undefined ? { rawInput: rawInput as never } : {}),
    };
    return [...this.flushBuffers(), event];
  }

  private handleToolCall(update: AcpSessionUpdate): ProviderEvent[] {
    const events = this.ensureToolCallStarted(update);
    const terminal = mapTerminalToolStatus(update.status);
    if (terminal && update.toolCallId && this.openCalls.has(update.toolCallId)) {
      events.push(...this.closeToolCall(update.toolCallId, terminal, extractToolOutput(update)));
    }
    return events;
  }

  private handleToolCallUpdate(update: AcpSessionUpdate): ProviderEvent[] {
    const toolCallId = update.toolCallId;
    if (!toolCallId) return [];
    const events = this.ensureToolCallStarted(update);
    const terminal = mapTerminalToolStatus(update.status);
    if (!terminal || !this.openCalls.has(toolCallId)) return events;
    events.push(...this.closeToolCall(toolCallId, terminal, extractToolOutput(update)));
    return events;
  }

  private closeToolCall(
    toolCallId: string,
    status: 'completed' | 'failed' | 'cancelled',
    rawOutput: string | undefined
  ): ProviderEvent[] {
    this.openCalls.delete(toolCallId);
    const capped = rawOutput !== undefined ? truncateToolOutput(rawOutput) : undefined;
    return [
      {
        type: 'tool_call_update',
        toolCallId,
        status,
        ...(capped ? { output: capped.output } : {}),
        ...(capped?.outputTruncated ? { outputTruncated: true } : {}),
      },
    ];
  }

  /** Flush buffered text/thoughts and cancel any tool calls still open at turn end. */
  finalize(): ProviderEvent[] {
    const events = this.flushBuffers();
    for (const toolCallId of this.openCalls) {
      events.push({ type: 'tool_call_update', toolCallId, status: 'cancelled' });
    }
    this.openCalls.clear();
    return events;
  }
}
