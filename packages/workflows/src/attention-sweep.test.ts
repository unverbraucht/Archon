import { describe, expect, test } from 'bun:test';
import { sweepFloor } from './attention-sweep';

describe('the idle sweep floor', () => {
  test('sweeps on a stream that has not swept yet', () => {
    expect(sweepFloor(1_000).due(5_000)).toBe(true);
  });

  test('waits for the floor while nothing was delivered', () => {
    const sweep = sweepFloor(1_000);
    expect(sweep.due(5_000)).toBe(true);
    expect(sweep.due(5_999)).toBe(false);
    expect(sweep.due(6_000)).toBe(true);
  });

  test('sweeps at once when an event was delivered, then waits again', () => {
    const sweep = sweepFloor(1_000);
    expect(sweep.due(5_000)).toBe(true);
    expect(sweep.due(5_500)).toBe(false);
    sweep.delivered();
    expect(sweep.due(5_600)).toBe(true);
    expect(sweep.due(5_700)).toBe(false);
  });
});
