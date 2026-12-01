/**
 * How often an attention stream with nothing delivered re-reads the items no run holds.
 *
 * That sweep is six install-wide reads: the stopped runs, the start ledger, the queued starts,
 * the open asks and the waits. It runs from the follower's caught-up hook, which fires on every
 * idle poll as well as after a delivery, and on SQLite the poll is once a second per open
 * console — so on an idle stream the sweep's cost tracked the registry's size, forever.
 *
 * A delivery still sweeps at once: an ask's answer writes an event on the run that left it, and
 * the sweep that follows that delivery is the one that closes the ask. Only the idle sweep waits.
 */
export const IDLE_SWEEP_FLOOR_MS = 10_000;

/** Whether an idle stream's sweep is due, given the last one, now, and the floor. */
export function idleSweepDue(
  lastSweepAt: number,
  now: number,
  floorMs = IDLE_SWEEP_FLOOR_MS
): boolean {
  return now - lastSweepAt >= floorMs;
}

/**
 * One stream's floor: `delivered()` marks an event that may have answered an ask, `due()`
 * answers whether this catch-up should sweep and takes the answer's place as the last sweep.
 */
export function sweepFloor(floorMs = IDLE_SWEEP_FLOOR_MS): {
  delivered: () => void;
  due: (now?: number) => boolean;
} {
  let lastSweepAt = 0;
  let delivered = true;
  return {
    delivered: () => {
      delivered = true;
    },
    due: (now = Date.now()) => {
      if (!delivered && !idleSweepDue(lastSweepAt, now, floorMs)) return false;
      delivered = false;
      lastSweepAt = now;
      return true;
    },
  };
}
