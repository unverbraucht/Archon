import { describe, expect, test } from 'bun:test';
import { readQuotaNotice } from './quota-notice';

const NOW = new Date('2026-11-24T02:00:00.000Z');

function secondsUntil(failure: { resetAt?: string } | undefined): number | undefined {
  if (failure?.resetAt === undefined) return undefined;
  return (Date.parse(failure.resetAt) - NOW.getTime()) / 1000;
}

describe('readQuotaNotice', () => {
  test('reads the notice and its reset', () => {
    const failure = readQuotaNotice(
      '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. ' +
        'Resets in 2m31s.',
      NOW
    );
    expect(failure?.class).toBe('quota_exhausted');
    expect(secondsUntil(failure)).toBe(151);
    expect(failure?.evidence).toContain('Individual quota reached');
  });

  test('the reply the CLI actually sent is read, and the countdown is the later clause', () => {
    // Verbatim from run e02474ea: four chunks, each its own paragraph, the window counting down.
    const reply = ['2m34s', '2m32s', '2m31s', '2m29s']
      .map(
        reset =>
          `\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. ` +
          `Resets in ${reset}.\n`
      )
      .join('');
    const failure = readQuotaNotice(reply, NOW);
    expect(failure?.class).toBe('quota_exhausted');
    expect(secondsUntil(failure)).toBe(149);
  });

  test('a notice that names no reset keeps the class and drops the deadline', () => {
    const failure = readQuotaNotice('Individual quota reached. Upgrade to continue.', NOW);
    expect(failure?.class).toBe('quota_exhausted');
    expect(failure?.resetAt).toBeUndefined();
  });

  test('the other windows the CLI names are recognised', () => {
    expect(readQuotaNotice('Allocated quota exceeded. Resets in 1h.', NOW)?.class).toBe(
      'quota_exhausted'
    );
    expect(secondsUntil(readQuotaNotice('Quota exceeded. Resets in 45s.', NOW))).toBe(45);
  });

  test('an hours-and-minutes reset is summed, not read as the first part', () => {
    expect(secondsUntil(readQuotaNotice('Quota exceeded. Resets in 1h 2m 3s.', NOW))).toBe(3723);
    expect(secondsUntil(readQuotaNotice('Quota exceeded. Resets in 1h2m', NOW))).toBe(3720);
  });

  test('an unreadable reset leaves the class without inventing a deadline', () => {
    const failure = readQuotaNotice('Quota exceeded. Resets in a little while.', NOW);
    expect(failure?.class).toBe('quota_exhausted');
    expect(failure?.resetAt).toBeUndefined();
    // A duration far past any subscription window is not a deadline to wait for.
    expect(readQuotaNotice('Quota exceeded. Resets in 1000h.', NOW)?.resetAt).toBeUndefined();
  });

  test('a notice followed by real content is content, not a limit', () => {
    const reply =
      'Individual quota reached is what the API returned earlier. Here is the plan:\n\n' +
      '1. Retry with the smaller model.\n2. Skip the expensive step.';
    expect(readQuotaNotice(reply, NOW)).toBeUndefined();
    // The notice line alone, then an answer: the CLI only ever sends the notice by itself.
    const appended = 'Individual quota reached. Resets in 2m31s.\n\nHere is the plan instead.';
    expect(readQuotaNotice(appended, NOW)).toBeUndefined();
  });

  test('the reset on its own line is part of the notice', () => {
    const failure = readQuotaNotice(
      'Individual quota reached. Please upgrade your subscription.\n\nResets in 2m31s.',
      NOW
    );
    expect(failure?.class).toBe('quota_exhausted');
    expect(secondsUntil(failure)).toBe(151);
  });

  test('an answer that merely mentions a quota keeps its turn', () => {
    expect(
      readQuotaNotice('The run failed because the account had quota exceeded last night.', NOW)
    ).toBeUndefined();
    expect(readQuotaNotice('Quota exceeded errors are retried by the outer loop.', NOW)).toBe(
      undefined
    );
    expect(
      readQuotaNotice('Individual quota reached is the error this classifier looks for.', NOW)
    ).toBeUndefined();
  });

  test('a structured answer is never a notice', () => {
    expect(
      readQuotaNotice('{"note":"Individual quota reached is the error we classify"}', NOW)
    ).toBeUndefined();
  });

  test('empty output is not a notice', () => {
    expect(readQuotaNotice('', NOW)).toBeUndefined();
    expect(readQuotaNotice('   \n  ', NOW)).toBeUndefined();
  });
});
