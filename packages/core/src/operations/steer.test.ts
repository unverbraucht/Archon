import { describe, expect, test } from 'bun:test';
import type { IWorkflowStore } from '@archon/workflows/store';
import { STEER_REQUEST_METADATA_PREFIX } from '@archon/workflows/steer-request';
import { requestSteer } from './steer';

function store(written = true) {
  const updates: Record<string, unknown>[] = [];
  return {
    updates,
    store: {
      updateWorkflowRunMetadataIfRunning: async (
        _id: string,
        metadata: Record<string, unknown>
      ) => {
        updates.push(metadata);
        return written;
      },
    } as Pick<IWorkflowStore, 'updateWorkflowRunMetadataIfRunning'>,
  };
}

describe('requestSteer', () => {
  test('records the request under its own metadata key, addressed to the node', async () => {
    const h = store();
    expect(
      await requestSteer(
        h.store,
        { id: 'run' },
        { node: 'implement', message: 'use the helper', actor: 'kread' }
      )
    ).toEqual({ kind: 'recorded' });
    expect(h.updates).toHaveLength(1);
    const [patch] = h.updates;
    const keys = Object.keys(patch);
    expect(keys).toHaveLength(1);
    expect(keys[0].startsWith(STEER_REQUEST_METADATA_PREFIX)).toBe(true);
    const recorded = patch[keys[0]] as Record<string, unknown>;
    expect(recorded).toEqual(
      expect.objectContaining({
        node: 'implement',
        text: 'use the helper',
        actor: 'kread',
      })
    );
    expect(typeof recorded.id).toBe('string');
    expect(typeof recorded.requestedAt).toBe('string');
  });

  test('refuses when the run stopped before the write', async () => {
    const h = store(false);
    expect(
      await requestSteer(
        h.store,
        { id: 'run' },
        { node: 'implement', message: 'hi', actor: 'kread' }
      )
    ).toEqual({ kind: 'refused', reason: 'not_running' });
  });
});
