/**
 * The steer operation: record the operator's message for a running run's node, named by the
 * run's id or by its item (`./run-target`), without interrupting the run. It is the
 * implementation of its declaration in `./operator-declarations`, joined to the table
 * through `./run-operations`.
 *
 * It records a request and delivers nothing itself: the run's live owner drains pending
 * requests into the addressed node's live provider session while that node's turn runs
 * (`drainOperatorSteers` in the agent stream), so delivery stays the engine's. A request
 * whose node is not running stays pending on the run row rather than being dropped.
 */
import { CLI_WORKFLOW_SURFACE, spellWorkflowCommand } from '@archon/workflows/deps';
import { steerRequestMetadata } from '@archon/workflows/steer-request';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import {
  notPermittedRefusal,
  notPermittedRefusalSchema,
  RunActionForbiddenError,
  type RunActor,
} from './run-authorization';
import {
  resolveRunTarget,
  runTargetByItemSchema,
  runTargetByRunSchema,
  runTargetRefusalKinds,
  runTargetRefusalSchemas,
  type RunTargetDeps,
} from './run-target';
import type { WorkflowOperations } from './workflow-operations';

/** What `runSteer` reads and writes, beside the run target. */
export interface RunSteerDeps extends RunTargetDeps {
  /** The engine's rule for who may act on a run, asked before the request is written. */
  operations: Pick<WorkflowOperations, 'assertRunActionAllowed'>;
  steers: { store: Pick<IWorkflowStore, 'updateWorkflowRunMetadataIfRunning'> };
}

const node = z.string().min(1).describe('The persisted step name of the node the message is for');
const message = z
  .string()
  .min(1)
  .describe("The operator's message, delivered to the node's live session at its next step");

export const runSteerInputSchema = z.union(
  [
    runTargetByRunSchema.extend({ node, message }),
    runTargetByItemSchema.omit({ all: true }).extend({ node, message }),
  ],
  { error: 'Name one run with run, or one item with project and item.' }
);

export const runSteerResultSchema = z.object({
  /** The run the request was recorded on, with the node it names. */
  runs: z.array(z.object({ runId: z.string(), workflowName: z.string(), node: z.string() })),
});
export type RunSteerRecorded = z.infer<typeof runSteerResultSchema>['runs'][number];

export const runSteerRefusalSchema = z.discriminatedUnion('code', [
  ...runTargetRefusalSchemas,
  notPermittedRefusalSchema,
  /** The run is not running, or stopped before the request was written. */
  z.object({ code: z.literal('not_running'), message: z.string() }),
  inputInvalidRefusalSchema,
]);
export type RunSteerRefusal = z.infer<typeof runSteerRefusalSchema>;

export const runSteerRefusals = refusalSet({
  name: 'RunSteerRefusal',
  schema: runSteerRefusalSchema,
  kinds: {
    ...runTargetRefusalKinds,
    not_permitted: 'forbidden',
    not_running: 'conflict',
    input_invalid: 'invalid',
  },
  described: {
    unknown: 'No run, project or item matches the target',
    forbidden: 'The caller may not steer the run',
    conflict: 'The run is not running, or the item names no one such run',
    invalid: 'The target is not one run or one item of one project',
  },
});

const { refuse } = runSteerRefusals;

/** The name a recorded request carries for the actor, for the event record and the framing. */
function actorLabel(actor: RunActor): string {
  switch (actor.kind) {
    case 'operator':
      return actor.declared ?? 'operator';
    case 'user':
      return actor.userId;
    case 'unidentified':
      return 'unidentified';
    case 'unresolved':
      return 'unresolved';
  }
}

const operation = operationOver<RunSteerDeps>();

/**
 * Record one steer request on a running run. The write is conditional on the run still
 * running; a request the write loses is refused, never held.
 */
export async function requestSteer(
  store: Pick<IWorkflowStore, 'updateWorkflowRunMetadataIfRunning'>,
  run: Pick<WorkflowRun, 'id'>,
  input: { node: string; message: string; actor: string }
): Promise<{ kind: 'recorded' } | { kind: 'refused'; reason: 'not_running' }> {
  const recorded = await store.updateWorkflowRunMetadataIfRunning(
    run.id,
    steerRequestMetadata({
      id: crypto.randomUUID(),
      node: input.node,
      text: input.message,
      actor: input.actor,
      requestedAt: new Date().toISOString(),
    })
  );
  return recorded ? { kind: 'recorded' } : { kind: 'refused', reason: 'not_running' };
}

/**
 * Record an operator's message for a running run's node, or an item's running run's node.
 * The write is conditional on the run still running; the live owner delivers the message
 * while the named node's turn runs, at that turn's next step, without interrupting it.
 */
const runSteer = operation(operatorDeclarations.runSteer, {
  input: runSteerInputSchema,
  result: runSteerResultSchema,
  refusals: {
    set: runSteerRefusals,
    codes: [
      'unknown_run',
      'unknown_project',
      'project_ambiguous',
      'unknown_item',
      'item_unreadable',
      'no_run',
      'several_runs',
      'not_permitted',
      'not_running',
    ],
  },
  run: async (deps, input, actor) => {
    const target = await resolveRunTarget(deps, input, {
      applies: run => run.status === 'running',
      statePhrase: 'running',
      takesAll: false,
    });
    if (!target.ok) return refuse(target.refusal);
    const [run] = target.runs;
    try {
      await deps.operations.assertRunActionAllowed(run, actor, 'steer');
    } catch (error) {
      if (error instanceof RunActionForbiddenError) return refuse(notPermittedRefusal(error));
      throw error;
    }
    const requested = await requestSteer(deps.steers.store, run, {
      node: input.node,
      message: input.message,
      actor: actorLabel(actor),
    });
    if (requested.kind === 'refused') {
      return refuse({
        code: 'not_running',
        message:
          `Run ${run.id} is not running, so no steer request was recorded. ` +
          `(on the CLI: \`${spellWorkflowCommand(CLI_WORKFLOW_SURFACE, `get ${run.id}`)}\`)`,
      });
    }
    return {
      ok: true,
      result: { runs: [{ runId: run.id, workflowName: run.workflow_name, node: input.node }] },
    };
  },
});

/** The steer operation; an entry on the operator table, joined through `runOperationEntries`. */
export const runSteerEntries = { runSteer } as const;
