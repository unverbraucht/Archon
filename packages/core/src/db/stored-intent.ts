/**
 * A start's stored intent: how a receipt binding's `intent` column is written and read back.
 *
 * The column is history — a receipt outlives the binary that admitted it — so a key this line
 * does not declare is dropped with a warning rather than failing the whole receipt, while every
 * field the schema declares is still checked.
 */
import { createLogger } from '@archon/paths';
import {
  checkoutHandoffSchema,
  resourceStartBindingIntentSchema,
  type ResourceStartBindingIntent,
} from '@archon/workflows/schemas/resource-start';
import { startOverridesSchema } from '@archon/workflows/schemas/start-overrides';
import { z } from 'zod';
import { storedLimitFields } from './start-limits';

export function parseStoredJson(value: unknown): unknown {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('db.resource_starts');
  return cachedLog;
}

/**
 * A stored intent, read as this binary's shape.
 *
 * The `intent` column is history: a receipt outlives the binary that admitted it, and a field
 * this line no longer declares — or one a newer line declares — used to fail the whole read,
 * so `trigger list` answered a zod `unrecognized_keys` error instead of the receipt
 * (measured 2026-11-29, after a line that had dropped the `message` field). An unknown key is
 * dropped and named in the log rather than failing the receipt; every field the schema declares
 * is still checked, and one that is malformed or missing is refused as before.
 */
function intentFromHistory(value: unknown): ResourceStartBindingIntent {
  const strict = resourceStartBindingIntentSchema.safeParse(value);
  if (strict.success) return strict.data;
  if (!strict.error.issues.every(issue => issue.code === 'unrecognized_keys')) {
    throw strict.error;
  }
  const keys = strict.error.issues.flatMap(issue =>
    issue.code === 'unrecognized_keys' ? issue.keys : []
  );
  // Observable by design: a fallback that silently changed what was read would hide the day a
  // writer starts storing a field this line does not declare.
  getLog().warn({ keys }, 'db.resource_start_intent_unknown_keys_stripped');
  return resourceStartBindingIntentSchema.strip().parse(value);
}

/**
 * Reverses `storableIntent` in `./start-receipt-writes`.
 *
 * The row is the argument rather than one parameter per column: the intent and the fields kept
 * beside it are paired by construction, so a reader that gained a column could not be called
 * with the arguments in a different order.
 */
export function readStoredIntent(row: Record<string, unknown>): ResourceStartBindingIntent {
  const parsed = {
    ...intentFromHistory(parseStoredJson(row.intent)),
    ...storedLimitFields(row.start_limit, row.grants_limit),
  };
  const stored = withEventInputs(
    typeof row.item_key === 'string' ? { ...parsed, itemKey: row.item_key } : parsed,
    row.event_input_names
  );
  const withOverrides =
    row.start_overrides == null
      ? stored
      : {
          ...stored,
          startOverrides: startOverridesSchema.parse(parseStoredJson(row.start_overrides)),
        };
  // A malformed field beside the intent throws like a malformed intent: read as absent, the
  // start would run on a config the operator did not choose, or with no commit pin.
  return row.checkout_from == null
    ? withOverrides
    : {
        ...withOverrides,
        checkoutFrom: checkoutHandoffSchema.parse(parseStoredJson(row.checkout_from)),
      };
}

function withEventInputs(
  stored: ResourceStartBindingIntent,
  eventInputNames: unknown
): ResourceStartBindingIntent {
  if (eventInputNames == null) return stored;
  const names = new Set(z.array(z.string()).parse(parseStoredJson(eventInputNames)));
  for (const name of names)
    if (!Object.hasOwn(stored.launch.inputs, name))
      throw new Error(`Stored binding intent lacks its event input '${name}'`);
  const entries = Object.entries(stored.launch.inputs);
  return {
    ...stored,
    launch: {
      ...stored.launch,
      inputs: Object.fromEntries(entries.filter(([name]) => !names.has(name))),
    },
    eventInputs: Object.fromEntries(entries.filter(([name]) => names.has(name))),
  };
}
