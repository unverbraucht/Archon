// @archon-test-isolated
import { describe, test, expect } from 'bun:test';

describe('resource start resource names', () => {
  test('the provider admission namespace is reserved', async () => {
    const {
      PROVIDER_RESOURCE_PREFIX,
      resourceStartIntentSchema,
      resourceStartBindingIntentSchema,
    } = await import('./schemas/resource-start');
    const reserved = `${PROVIDER_RESOURCE_PREFIX}claude`;
    for (const schema of [
      resourceStartIntentSchema.shape.resource,
      resourceStartBindingIntentSchema.shape.resource,
    ]) {
      expect(schema.safeParse(reserved).success).toBe(false);
      expect(schema.safeParse('deploy-lane').success).toBe(true);
    }
  });
});

import { z } from 'zod';
import {
  ADMISSION_CHECKOUT_GUARD_METADATA_KEY,
  preparedWorkflowLaunchSchema,
  readAdmissionCheckoutGuard,
} from './schemas/resource-start';
import { jsonValueSchema } from './output-ref';

describe('prepared checkout guard declaration', () => {
  const launch = {
    version: 2,
    run: {
      id: crypto.randomUUID(),
      workflow_name: 'test',
      codebase_id: 'codebase',
      user_message: '',
      metadata: { source: { anchor: 'saved' }, inputs: { name: 'value' } },
    },
    execution: { cwd: '/project', conversationId: 'conversation', isolation: { kind: 'in-place' } },
  };
  for (const value of [true, false, undefined, null, 'false', 0]) {
    test(`reads ${String(value)} without weakening legacy declarations`, () => {
      const prepared = preparedWorkflowLaunchSchema.parse({
        ...launch,
        run: {
          ...launch.run,
          metadata: {
            ...launch.run.metadata,
            ...(value === undefined ? {} : { [ADMISSION_CHECKOUT_GUARD_METADATA_KEY]: value }),
          },
        },
      });
      if (typeof value !== 'boolean' && value !== undefined)
        expect(() => readAdmissionCheckoutGuard(prepared)).toThrow('expected a boolean');
      else expect(readAdmissionCheckoutGuard(prepared)).toBe(value ?? true);
    });
  }
  test('upgrades shipped v1 and v2 launches without rewriting their metadata', () => {
    for (const stored of [
      launch,
      {
        ...launch,
        version: 1,
        run: {
          ...launch.run,
          conversation_id: 'conversation',
          user_id: 'operator',
        },
      },
    ]) {
      const prepared = preparedWorkflowLaunchSchema.parse(stored);
      expect(readAdmissionCheckoutGuard(prepared)).toBe(true);
      expect(prepared.run.metadata).toEqual(launch.run.metadata);
    }
  });
  test('the shipped strict v2 envelope accepts and preserves the additive metadata key', () => {
    // Historical reader fixture: changing this would stop proving rollback compatibility.
    const shippedV2 = z
      .object({
        version: z.literal(2),
        run: z
          .object({
            id: z.string().uuid(),
            workflow_name: z.string().min(1),
            codebase_id: z.string().min(1),
            user_message: z.string(),
            metadata: z.record(z.string(), jsonValueSchema),
            working_path: z.string().min(1).optional(),
            origin: z
              .object({
                conversationId: z.string().optional(),
                parentConversationId: z.string().optional(),
                userId: z.string().optional(),
              })
              .strict()
              .optional(),
          })
          .strict(),
        execution: z
          .object({
            cwd: z.string().min(1),
            conversationId: z.string().min(1),
            isolation: z.discriminatedUnion('kind', [
              z.object({ kind: z.literal('in-place') }).strict(),
              z
                .object({
                  kind: z.literal('worktree'),
                  branch: z.string().min(1).optional(),
                  fromBranch: z.string().min(1).optional(),
                  baseOverride: z.string().min(1).optional(),
                })
                .strict(),
            ]),
          })
          .strict(),
      })
      .strict();
    const current = preparedWorkflowLaunchSchema.parse({
      ...launch,
      run: {
        ...launch.run,
        metadata: { ...launch.run.metadata, [ADMISSION_CHECKOUT_GUARD_METADATA_KEY]: false },
      },
    });
    expect(shippedV2.parse(current)).toEqual(current);
  });
});

describe('resource start receipt origin in run metadata', () => {
  test('a written origin reads back its receipt; a malformed one reads as no receipt', async () => {
    const { RESOURCE_START_METADATA_KEY, readResourceStartReceiptId } = await import(
      './schemas/resource-start'
    );
    const receiptId = '0b6f3c1e-4a5d-4f6e-9a7b-1c2d3e4f5a6b';
    const read = (origin: unknown): string | undefined =>
      readResourceStartReceiptId({ [RESOURCE_START_METADATA_KEY]: origin });

    expect(read({ receiptId, bindingId: 'deploy' })).toBe(receiptId);
    expect(readResourceStartReceiptId(undefined)).toBeUndefined();
    for (const malformed of [
      null,
      'text',
      [receiptId],
      { bindingId: 'deploy' },
      { receiptId: 7, bindingId: 'deploy' },
      { receiptId: 'not-a-uuid', bindingId: 'deploy' },
    ])
      expect(read(malformed)).toBeUndefined();
  });
});

describe("a start's run-config choice", () => {
  test("a trigger file cannot declare one, and a start is a file or the binding's own", async () => {
    const { runConfigOverrideSchema, resourceStartBindingIntentSchema, triggerConfigSchema } =
      await import('./schemas/resource-start');
    const binding = {
      bindingId: 'b',
      bindingRevision: null,
      hostId: 'h',
      runAsUserId: 'u',
      resource: 'r',
      overlap: 'queue',
      launch: { cwd: '/repo', workflowName: 'w', inputs: {}, isolation: { kind: 'default' } },
    };
    const file = (extra: Record<string, unknown>) => ({
      version: 1,
      sourceInstanceId: 'source',
      binding: { ...binding, ...extra },
    });

    // Which config a start uses is the operator's decision about that start, so a binding
    // file cannot carry it: the field is not part of the file's shape at all.
    const declared = triggerConfigSchema.safeParse(
      file({ runConfigOverride: { kind: 'file', path: '/repo/flash.yaml' } })
    );
    expect(declared.success).toBe(false);

    for (const override of [
      { kind: 'file', path: '/repo/flash.yaml' },
      { kind: 'binding' },
    ] as const) {
      expect(runConfigOverrideSchema.parse(override)).toEqual(override);
      expect(
        resourceStartBindingIntentSchema.safeParse({ ...binding, runConfigOverride: override })
          .success
      ).toBe(true);
    }
    // A kind nobody reads, and a file with no path, are refused rather than guessed at.
    expect(runConfigOverrideSchema.safeParse({ kind: 'install' }).success).toBe(false);
    expect(runConfigOverrideSchema.safeParse({ kind: 'file', path: '' }).success).toBe(false);
  });
});

describe('item mapping', () => {
  test('makes a key of text or a number and refuses any other value, naming the field', async () => {
    const { mappedItemKey } = await import('./schemas/resource-start');
    const mapping = { field: 'number', prefix: 'issue-' };
    expect(mappedItemKey(mapping, 42)).toEqual({ ok: true, key: 'issue-42' });
    expect(mappedItemKey({ field: 'id' }, 'abc')).toEqual({ ok: true, key: 'abc' });
    for (const [value, reason] of [
      [undefined, "field 'number' is missing"],
      ['', "field 'number' is empty"],
      [true, "field 'number' is not text or a number"],
      ['x'.repeat(200), "field 'number' makes an item key longer than 200 characters"],
    ] as const)
      expect(mappedItemKey(mapping, value)).toEqual({ ok: false, reason });
  });

  test("a run-ended or asks-settled file reads the item's answers; a linked one is refused", async () => {
    const { triggerConfigSchema } = await import('./schemas/resource-start');
    const file = (on: unknown) => ({
      version: 1,
      sourceInstanceId: 'source',
      binding: {
        bindingId: 'b',
        bindingRevision: null,
        hostId: 'h',
        runAsUserId: 'u',
        resource: 'r',
        overlap: 'queue',
        launch: { cwd: '/repo', workflowName: 'w', inputs: {}, isolation: { kind: 'default' } },
      },
      on,
    });
    const inputs = { decided: { item: 'answers' } };
    const runEnded = { workflowName: 'plan', outcome: 'done', inputs };
    for (const on of [
      { runEnded },
      { asksSettled: { workflowName: 'plan', settled: 'answered', inputs } },
    ])
      expect(triggerConfigSchema.safeParse(file(on)).success).toBe(true);
    const linked = triggerConfigSchema.safeParse(
      file({ runEnded: { ...runEnded, linked: { kind: 'part_of', holder: 'to' } } })
    );
    expect(linked.error?.issues.map(issue => issue.message)).toEqual([
      "A linked start is on a holder item, so it cannot read the item's answers; read them in the started stage",
    ]);
  });

  test('a trigger file reads a linked entry only beside linked.items', async () => {
    const { triggerConfigSchema } = await import('./schemas/resource-start');
    const file = (linked: unknown) => ({
      version: 1,
      sourceInstanceId: 'source',
      binding: {
        bindingId: 'b',
        bindingRevision: null,
        hostId: 'h',
        runAsUserId: 'u',
        resource: 'r',
        overlap: 'queue',
        launch: { cwd: '/repo', workflowName: 'w', inputs: {}, isolation: { kind: 'default' } },
      },
      on: {
        runEnded: {
          workflowName: 'split',
          outcome: 'split',
          linked,
          inputs: { brief: { entry: '/brief' } },
        },
      },
    });
    const named = { kind: 'part_of', holder: 'from', items: '/start' };
    expect(triggerConfigSchema.safeParse(file(named)).success).toBe(true);
    const unnamed = triggerConfigSchema.safeParse(file({ kind: 'part_of', holder: 'from' }));
    expect(unnamed.error?.issues.map(issue => issue.message)).toEqual([
      'An input reads { entry }, but only a linked start with linked.items has an entry per started item',
    ]);
  });

  test('a trigger file maps an item only when fire-only', async () => {
    const { triggerConfigSchema } = await import('./schemas/resource-start');
    const fireOnly = {
      version: 1,
      sourceInstanceId: 'source',
      binding: {
        bindingId: 'b',
        bindingRevision: null,
        hostId: 'h',
        runAsUserId: 'u',
        resource: 'r',
        overlap: 'queue',
        launch: { cwd: '/repo', workflowName: 'w', inputs: {}, isolation: { kind: 'default' } },
      },
      item: { field: 'number' },
    };
    expect(triggerConfigSchema.safeParse(fireOnly).success).toBe(true);
    const timer = triggerConfigSchema.safeParse({
      ...fireOnly,
      schedule: { intervalSeconds: 60, runAtLoad: false },
    });
    expect(timer.error?.issues.map(issue => issue.message)).toEqual([
      'A timer binding maps no item: a tick is about no item',
    ]);
  });
});
