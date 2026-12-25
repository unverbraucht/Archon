/**
 * The steer operation's conformance fixtures: every surface (core called directly, the CLI,
 * HTTP, chat tools) runs them through its own transport, from `runOperatorConformance`, and
 * must return the same result, or the same refusal, for the same input.
 */
import { describe, expect, test } from 'bun:test';
import { readSteerRequests } from '@archon/workflows/steer-request';
import type { RunSteerRefusal } from './steer';
import { invokeOperation } from './operation';
import type { ConformanceHost, SurfaceOutcome } from './operation.conformance';
import { operatorOperations } from './operator-operations';
import { RunActionForbiddenError } from './run-authorization';

/** The steer operation's fixtures, over the install `host` opens. */
export function runSteerConformance(host: ConformanceHost): void {
  describe('run steer', () => {
    const { call } = host;

    let items = 0;
    const newItem = (): string => {
      items += 1;
      return `steer-${String(items)}`;
    };

    /** A running run no process owns. */
    async function runningRun(fields: { item?: string } = {}): Promise<string> {
      const run = await host.store.createWorkflowRun({
        workflow_name: 'review',
        user_message: '',
        codebase_id: host.codebaseId,
        ...(fields.item === undefined ? {} : { item_key: fields.item }),
      });
      await host.store.claimPendingWorkflowRun(run.id);
      return run.id;
    }

    async function requestsOf(runId: string) {
      return readSteerRequests((await host.store.getWorkflowRun(runId))?.metadata);
    }

    // The message is prose for whoever reads it, so only its presence is compared.
    const refused = (code: RunSteerRefusal['code'], fields: object = {}): SurfaceOutcome => ({
      ok: false,
      refusal: { code, message: expect.any(String), ...fields } as RunSteerRefusal,
    });

    test("a running run's node records the request, addressed and attributed", async () => {
      const runId = await runningRun();
      expect(
        await call('runSteer', { run: runId, node: 'review', message: 'use the helper' })
      ).toEqual({
        ok: true,
        result: { runs: [{ runId, workflowName: 'review', node: 'review' }] },
      });
      const requests = await requestsOf(runId);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toEqual(
        expect.objectContaining({ node: 'review', text: 'use the helper' })
      );
      expect(typeof requests[0]?.actor).toBe('string');
      expect((await host.store.getWorkflowRun(runId))?.status).toBe('running');
    });

    test("an item's one running run is named by the item", async () => {
      const item = newItem();
      const runId = await runningRun({ item });
      expect(
        await call('runSteer', { project: 'conformance', item, node: 'review', message: 'hi' })
      ).toEqual({
        ok: true,
        result: { runs: [{ runId, workflowName: 'review', node: 'review' }] },
      });
    });

    test('a run that is not running records nothing', async () => {
      const { id: pending } = await host.store.createWorkflowRun({
        workflow_name: 'review',
        user_message: '',
        codebase_id: host.codebaseId,
      });
      expect(await call('runSteer', { run: pending, node: 'review', message: 'hi' })).toEqual(
        refused('not_running')
      );
      expect(await requestsOf(pending)).toEqual([]);
    });

    test('a caller the run refuses is refused not_permitted, and nothing is recorded', async () => {
      const runId = await runningRun();
      const operations = host.deps.operations;
      const allowed = operations.assertRunActionAllowed;
      // Every surface's caller is the operator; this run's rule refuses whoever asks.
      operations.assertRunActionAllowed = async () => {
        throw new RunActionForbiddenError('steer', 'someone-else');
      };
      try {
        expect(await call('runSteer', { run: runId, node: 'review', message: 'hi' })).toEqual(
          refused('not_permitted')
        );
      } finally {
        operations.assertRunActionAllowed = allowed;
      }
      expect(await requestsOf(runId)).toEqual([]);
    });

    test('the engine check refuses a user who neither started the run nor is an admin', async () => {
      const runId = await runningRun();
      const steerAs = (userId: string) =>
        invokeOperation(
          operatorOperations.runSteer,
          host.deps,
          { run: runId, node: 'review', message: 'hi' },
          { kind: 'user', userId },
          'conformance'
        );
      expect(await steerAs('steer-other')).toEqual({
        ok: false,
        refusal: {
          code: 'not_permitted',
          message: expect.stringContaining('steer'),
        },
      });
      expect(await requestsOf(runId)).toEqual([]);
    });

    test('a target that names nothing, or an input that is no target, is refused', async () => {
      expect(await call('runSteer', { run: 'no-such-run', node: 'review', message: 'hi' })).toEqual(
        refused('unknown_run')
      );
      expect(
        await call('runSteer', {
          project: 'conformance',
          item: 'x',
          all: true,
          node: 'review',
          message: 'hi',
        })
      ).toEqual(refused('input_invalid'));
      expect(await call('runSteer', { run: 'x', node: '', message: 'hi' })).toEqual(
        refused('input_invalid')
      );
    });
  });
}
