import { describe, expect, test } from 'bun:test';
import { TOOL_OUTPUT_MAX_CHARS } from '@archon/provider-contract';
import { AcpStreamMapper, mapAcpStopReason, mapAcpUsage } from './stream-mapper';
import { augmentPromptForJsonSchema, tryParseStructuredOutput } from './structured-output';

describe('AcpStreamMapper', () => {
  test('coalesces text/thought deltas and flushes across tool boundaries', () => {
    const mapper = new AcpStreamMapper();
    expect(
      mapper.handleUpdate({
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Plan ' } },
      })
    ).toEqual([]);
    expect(
      mapper.handleUpdate({
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'step' } },
      })
    ).toEqual([]);
    expect(
      mapper.handleUpdate({
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } },
      })
    ).toEqual([{ type: 'agent_thought_chunk', text: 'Plan step' }]);
    expect(
      mapper.handleUpdate({
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world' } },
      })
    ).toEqual([]);
    expect(
      mapper.handleUpdate({
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'c1',
          name: 'run_command',
          title: 'echo hi',
          rawInput: { CommandLine: 'echo hi' },
          status: 'in_progress',
        },
      })
    ).toEqual([
      { type: 'agent_message_chunk', text: 'Hello world' },
      {
        type: 'tool_call',
        toolCallId: 'c1',
        name: 'run_command',
        title: 'echo hi',
        rawInput: { CommandLine: 'echo hi' },
      },
    ]);
    expect(
      mapper.handleUpdate({
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'c1',
          status: 'completed',
          rawOutput: { output: 'hi\n' },
        },
      })
    ).toEqual([
      { type: 'tool_call_update', toolCallId: 'c1', status: 'completed', output: 'hi\n' },
    ]);
    expect(mapper.accumulatedReply).toBe('Hello world');
    expect(mapper.finalize()).toEqual([]);
  });

  test('cancels unclosed tool calls and truncates oversized tool output', () => {
    const mapper = new AcpStreamMapper();
    const huge = 'x'.repeat(TOOL_OUTPUT_MAX_CHARS + 50);
    mapper.handleUpdate({
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'big',
        name: 'view_file',
        status: 'in_progress',
      },
    });
    const closed = mapper.handleUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'big',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: huge } }],
      },
    });
    expect(closed).toHaveLength(1);
    const update = closed[0];
    expect(update?.type).toBe('tool_call_update');
    if (update?.type === 'tool_call_update') {
      expect(update.output?.length).toBe(TOOL_OUTPUT_MAX_CHARS);
      expect(update.outputTruncated).toBe(true);
    }

    mapper.handleUpdate({
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'dangling',
        name: 'run_command',
        status: 'in_progress',
      },
    });
    expect(mapper.finalize()).toEqual([
      { type: 'tool_call_update', toolCallId: 'dangling', status: 'cancelled' },
    ]);
  });

  test('maps ACP usage and stopReason', () => {
    expect(
      mapAcpUsage({
        inputTokens: 100,
        outputTokens: 20,
        cachedReadTokens: 40,
        cachedWriteTokens: 5,
        totalTokens: 120,
      })
    ).toEqual({ input: 100, output: 20, cacheRead: 40, cacheWrite: 5, total: 120 });
    expect(mapAcpStopReason('end_turn')).toBe('end_turn');
    expect(mapAcpStopReason('unknown_vendor_reason')).toBeUndefined();
  });
});

describe('structured output helpers', () => {
  test('augments prompt and parses clean, fenced, preamble, and repaired JSON objects', () => {
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
    expect(augmentPromptForJsonSchema('Check it', schema)).toContain('"ok"');
    expect(tryParseStructuredOutput('{"ok": true}')).toEqual({ ok: true });
    expect(tryParseStructuredOutput('```json\n{"ok": true}\n```')).toEqual({ ok: true });
    expect(tryParseStructuredOutput('Sure, here is the result:\n{"ok": true}')).toEqual({
      ok: true,
    });
    expect(tryParseStructuredOutput('{ok: true,}')).toEqual({ ok: true });
    expect(tryParseStructuredOutput('[1, 2, 3]')).toBeUndefined();
    expect(tryParseStructuredOutput('plain text without json')).toBeUndefined();
  });
});
