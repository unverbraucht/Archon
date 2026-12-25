/**
 * The messages a node attempt hands its live provider session, from two producers. The
 * engine writes one factual message when a stall is raised by tool-call attention, the way
 * an operator types "idle?" into a stuck session, and the agent decides what to do; the
 * engine never ends or interrupts the call, and those messages are bounded per attempt and
 * spaced by the attention threshold. An operator's steer request, drained from the run's
 * metadata by the stream's stop check, is the second producer: it is pushed into the same
 * channel, framed with who sent it, and is never bounded by the stall policy — that policy
 * bounds only the engine's check-ins. The channel itself exists whenever the provider
 * declares `turnMessages`; a provider that does not gets every message recorded as refused.
 */
import { createLogger } from '@archon/paths';
import { logWorkflowEvent } from './logger';
import { createTurnMessageQueue, type ProviderCapabilities } from '@archon/provider-contract';
import {
  DEFAULT_STALL_MESSAGE_LIMIT,
  DEFAULT_TOOL_CALL_ATTENTION_MS,
  type WorkflowContinuationConfig,
} from './schemas/run-config';
import type { StallMessageEventData } from './schemas/workflow-event';
import type { IWorkflowStore } from './store';
import type { StreamStall } from './tool-call-attention';

export interface StallMessengerOptions {
  store: Pick<IWorkflowStore, 'createWorkflowEvent'>;
  /** Where the run's transcript lives: every record is also a transcript row. */
  logDir: string;
  runId: string;
  /** The persisted step name the events are written under. */
  stepName: string;
  provider: string;
  /** The loop iteration, for a loop node. */
  iteration?: number;
  capabilities: Pick<ProviderCapabilities, 'turnMessages'>;
  /** The run's `workflows` policy: `stallMessageLimit` and `toolCallAttentionMs`. */
  policy: Pick<WorkflowContinuationConfig, 'stallMessageLimit' | 'toolCallAttentionMs'> | undefined;
  now?: () => number;
}

/** One stream pass's channel: what its sendQuery receives, and the checks its stop check runs. */
export interface StallMessagePass {
  /** `turnMessages` for this pass's sendQuery; undefined when the provider cannot take one. */
  readonly turnMessages: AsyncIterable<string> | undefined;
  /** Sends an engine message when the pass's current stall calls for one. */
  check(stall: StreamStall | undefined): Promise<void>;
  /**
   * Hands an operator's message to this pass's session, framed with who sent it, and records
   * it. False when the pass's channel is closed — the request stays pending for the next
   * pass. On a provider that cannot take messages, records the refusal and returns true, so
   * the request is cleared rather than retried forever.
   */
  pushOperator(text: string, actor: string): Promise<boolean>;
  /** The provider refused the last message it was handed; `error` is its report. */
  refused(error: string): Promise<void>;
  close(): void;
}

/** Listed calls per message; the rest are counted. */
const LISTED_CALLS = 3;

/**
 * One node attempt's messenger. The engine's count spans the attempt's passes (a
 * structured-output reask is another pass of the same attempt); each pass gets its own
 * channel, because each sendQuery is its own live session. Operator messages are per pass
 * too: a request the stop check drains between passes stays pending on the run row until a
 * pass's channel takes it.
 */
export function createStallMessenger(options: StallMessengerOptions): {
  openPass(): StallMessagePass;
} {
  const now = options.now ?? Date.now;
  const supported = options.capabilities.turnMessages === true;
  const limit = options.policy?.stallMessageLimit ?? DEFAULT_STALL_MESSAGE_LIMIT;
  const thresholdMs = options.policy?.toolCallAttentionMs ?? DEFAULT_TOOL_CALL_ATTENTION_MS;
  const enabled = limit > 0 && thresholdMs > 0;
  let count = 0;
  let lastSentAt = 0;
  let unsupportedRecorded = false;

  // Both writers log their own failure and never throw: observability must not fail live work.
  const record = async (data: StallMessageEventData): Promise<void> => {
    await options.store.createWorkflowEvent({
      workflow_run_id: options.runId,
      event_type: 'stall_message',
      step_name: options.stepName,
      data,
    });
    await logWorkflowEvent(options.logDir, options.runId, {
      type: 'stall_message',
      step: options.stepName,
      stall_message: data,
    });
  };
  const logFields = {
    workflowRunId: options.runId,
    nodeId: options.stepName,
    provider: options.provider,
    ...(options.iteration !== undefined ? { iteration: options.iteration } : {}),
  };
  const iterationField = {
    ...(options.iteration !== undefined ? { iteration: options.iteration } : {}),
  };

  async function recordUnsupported(): Promise<void> {
    if (unsupportedRecorded) return;
    unsupportedRecorded = true;
    createLogger('workflow.stall-message').warn(logFields, 'workflow.stall_message_unsupported');
    await record({
      sent: false,
      reason: 'provider_unsupported',
      provider: options.provider,
      ...iterationField,
    });
  }

  return {
    openPass(): StallMessagePass {
      if (!supported) {
        return {
          turnMessages: undefined,
          close: () => undefined,
          refused: () => Promise.resolve(),
          check: async stall => {
            if (!enabled) return;
            if (stall !== undefined) await recordUnsupported();
          },
          pushOperator: async (text, actor) => {
            createLogger('workflow.stall-message').warn(
              { ...logFields, actor },
              'workflow.stall_message_unsupported'
            );
            await record({
              sent: false,
              reason: 'provider_unsupported',
              sender: 'operator',
              actor,
              text,
              provider: options.provider,
              ...iterationField,
            });
            return true;
          },
        };
      }
      const queue = createTurnMessageQueue();
      // What the provider was last handed, so a refusal names the message it refused.
      let lastHanded: { sender: 'engine' | 'operator'; actor?: string; text: string } | undefined;
      return {
        turnMessages: queue,
        close: () => {
          queue.close();
        },
        refused: async error => {
          createLogger('workflow.stall-message').warn(
            { ...logFields, count, limit },
            'workflow.stall_message_refused'
          );
          await record({
            sent: false,
            reason: 'provider_refused',
            ...(lastHanded !== undefined
              ? {
                  sender: lastHanded.sender,
                  ...(lastHanded.actor !== undefined ? { actor: lastHanded.actor } : {}),
                  text: lastHanded.text,
                }
              : {}),
            provider: options.provider,
            ...iterationField,
            ...(count > 0 ? { count, limit } : {}),
            error,
          });
        },
        pushOperator: async (text, actor) => {
          const framed = `Message from the operator (${actor}):\n${text}`;
          // A closed pass took nothing; the request stays pending for the next pass.
          if (!queue.push(framed)) return false;
          lastHanded = { sender: 'operator', actor, text: framed };
          createLogger('workflow.stall-message').info(
            { ...logFields, actor },
            'workflow.stall_message_sent'
          );
          await record({
            sent: true,
            sender: 'operator',
            actor,
            provider: options.provider,
            ...iterationField,
            text: framed,
          });
          return true;
        },
        check: async stall => {
          if (!enabled) return;
          if (stall === undefined || stall.length === 0 || count >= limit) return;
          const time = now();
          if (count > 0 && time - lastSentAt < thresholdMs) return;
          const open = stall.map(call => ({
            toolCallId: call.toolCallId,
            name: call.name,
            ...(call.title !== undefined ? { title: call.title } : {}),
            openForMs: Math.max(0, time - Date.parse(call.startedAt)),
            noProgressMs: Math.max(0, time - Date.parse(call.lastProgressAt)),
          }));
          const text = stallMessageText(open, count + 1, limit);
          // A closed pass took nothing; the next pass's check tries again.
          if (!queue.push(text)) return;
          lastHanded = { sender: 'engine', text };
          count += 1;
          lastSentAt = time;
          createLogger('workflow.stall-message').info(
            { ...logFields, count, limit, openCalls: open.length },
            'workflow.stall_message_sent'
          );
          await record({
            sent: true,
            sender: 'engine',
            provider: options.provider,
            ...iterationField,
            count,
            limit,
            open,
            text,
          });
        },
      };
    },
  };
}

interface OpenCall {
  toolCallId: string;
  name: string;
  title?: string;
  openForMs: number;
  noProgressMs: number;
}

/**
 * The engine's message: facts only. How long the stalled work has shown no progress and what
 * is open. It gives no instruction about the work; the agent may say it is waiting on
 * purpose and keep waiting.
 */
function stallMessageText(open: readonly OpenCall[], count: number, limit: number): string {
  const quiet = Math.min(...open.map(call => call.noProgressMs));
  const listed = open.slice(0, LISTED_CALLS).map(call => {
    const kind = call.toolCallId.startsWith('subtask:') ? 'background task' : 'tool call';
    const title = call.title ? ` ("${call.title}")` : '';
    return `- ${kind} ${call.name}${title}, open for ${duration(call.openForMs)}`;
  });
  const more = open.length - listed.length;
  return [
    `Archon engine check-in (automatic message ${String(count)} of ${String(limit)}): ` +
      `no progress has been reported for ${duration(quiet)} on this open work:`,
    ...listed,
    ...(more > 0 ? [`- and ${String(more)} more`] : []),
    'This message carries no instruction about your work. ' +
      'If you are waiting on purpose, you can say so and keep waiting.',
  ].join('\n');
}

function duration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes >= 1) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const seconds = Math.floor(ms / 1000);
  return `${seconds} second${seconds === 1 ? '' : 's'}`;
}
