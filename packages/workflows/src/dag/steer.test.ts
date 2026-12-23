// @archon-test-isolated
import { describe, it, expect, beforeEach, afterEach, setSystemTime } from 'bun:test';
import { mkdir, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { removeTempTree } from '@archon/paths/test-utils';
import { getProviderCapabilities } from '@archon/providers';
import { STEER_REQUEST_METADATA_PREFIX } from '../steer-request';
import {
  createMockStore,
  withProviderCapabilities,
  mockProviderRegistry,
  mockSendQueryDag,
  createMockDeps,
  persistedEvents,
  minimalConfig,
  dagOptions,
  makeWorkflowRun,
} from './test-utils';
import { executeDagWorkflow } from '../dag-executor';

describe('the owner delivers an operator steer', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = join(tmpdir(), `steer-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(join(testDir, '.archon', 'commands'), { recursive: true });
    await writeFile(join(testDir, '.archon', 'commands', 'my-cmd.md'), 'Check CI');
    mockSendQueryDag.mockClear();
  });

  afterEach(async () => {
    setSystemTime();
    await removeTempTree(testDir);
  });

  async function runNode(node: string) {
    const store = createMockStore();
    const workflowRun = makeWorkflowRun(`steer-${node}`);
    workflowRun.metadata[`${STEER_REQUEST_METADATA_PREFIX}req-1`] = {
      id: 'req-1',
      node,
      text: 'use the helper',
      actor: 'kread',
      requestedAt: new Date().toISOString(),
    };
    store.getWorkflowRunStatus.mockImplementation(async () => workflowRun.status);
    store.getWorkflowRun.mockImplementation(async () => workflowRun);
    const clears: Record<string, unknown>[] = [];
    store.updateWorkflowRunMetadataIfRunning.mockImplementation(async (_id, patch) => {
      clears.push(patch);
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete workflowRun.metadata[key];
        else workflowRun.metadata[key] = value;
      }
      return true;
    });
    const received: string[] = [];
    let reader: Promise<void> | undefined;
    mockSendQueryDag.mockImplementation(async function* (_prompt, _cwd, _session, options) {
      // Read the channel to its close, so a request that is never delivered cannot hang the test.
      const turnMessages = options?.turnMessages;
      if (turnMessages) {
        reader = (async () => {
          for await (const text of turnMessages) received.push(text);
        })();
      }
      yield { type: 'tool_call', toolCallId: 'call', name: 'Bash', title: 'sleep 900' };
      yield { type: 'tool_call_update', toolCallId: 'call', status: 'completed' };
      // Past the status-check interval, so the stop check drains pending requests. No call is
      // open, so the engine's own stall check-in stays silent.
      setSystemTime(new Date(Date.now() + 11_000));
      yield { type: 'agent_thought_chunk', text: 'working' };
      yield { type: 'agent_message_chunk', text: 'DONE' };
      yield { type: 'result', sessionId: 'session' };
      yield { type: 'settled' };
    });
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(
          store,
          withProviderCapabilities(mockProviderRegistry, 'claude', {
            ...getProviderCapabilities('claude'),
            backgroundWork: 'reported',
          })
        ),
        workflowProvider: 'claude',
        config: {
          ...minimalConfig,
          workflows: { autoResumeOnQuotaReset: false, toolCallAttentionMs: 20 },
        },
        cwd: testDir,
        workflow: {
          name: 'steer',
          nodes: [
            {
              id: 'ci',
              kind: 'agent',
              source: { kind: 'command', name: 'my-cmd' },
              idle_timeout: 60_000,
            },
          ],
        },
        workflowRun,
      })
    );
    await reader;
    const events = persistedEvents(store);
    return {
      received,
      clears,
      messages: events.filter(event => event.event_type === 'stall_message'),
      completed: events.some(event => event.event_type === 'node_completed'),
    };
  }

  it('delivers a request naming the running node, framed with the actor, and clears it', async () => {
    const outcome = await runNode('ci');
    expect(outcome.completed).toBe(true);
    expect(outcome.received).toEqual(['Message from the operator (kread):\nuse the helper']);
    expect(outcome.messages).toEqual([
      expect.objectContaining({
        step_name: 'ci',
        data: expect.objectContaining({
          sent: true,
          sender: 'operator',
          actor: 'kread',
          provider: 'claude',
        }),
      }),
    ]);
    expect(outcome.clears).toEqual([{ [`${STEER_REQUEST_METADATA_PREFIX}req-1`]: null }]);
  });

  it('leaves a request naming another node pending and undelivered', async () => {
    const outcome = await runNode('other');
    expect(outcome.completed).toBe(true);
    expect(outcome.received).toEqual([]);
    expect(outcome.messages).toEqual([]);
    expect(outcome.clears).toEqual([]);
  });
});
