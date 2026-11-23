import {
  InvalidProviderRunConfigError,
  normalizedConfigString,
  snapshotConfigSchema,
  type ProviderConfigScope,
} from '@archon/provider-contract';
import { z } from 'zod';
import { AGY_EFFORTS, AGY_MODES } from './capabilities';

const configStringSchema = normalizedConfigString(
  z.string().regex(/\S/, 'expected a non-blank string'),
  'trim'
);

const portableFields = {
  model: configStringSchema.optional(),
  effort: z.enum(AGY_EFFORTS, { error: `expected ${AGY_EFFORTS.join(', ')}` }).optional(),
  mode: z.enum(AGY_MODES, { error: `expected ${AGY_MODES.join(', ')}` }).optional(),
  sandbox: z.boolean().optional(),
  /**
   * Start the CLI with `--dangerously-skip-permissions`, so it asks about no tool call.
   * Off by default. It removes the CLI's own prompt, not Archon's governance: the node's
   * `allowed_tools` / `denied_tools` still reach the CLI as a PreToolUse hook, which the
   * CLI evaluates and honours whether or not it prompts (verified against the ACP server on
   * 1.5.14 and 1.5.15).
   * A node that declares no tool policy has nothing to enforce, so the flag then means
   * what it says: every edit and command is approved.
   */
  skipPermissions: z.boolean().optional(),
};

const localFields = {
  /** Override path to the `agy` CLI executable. */
  agyBinaryPath: configStringSchema.optional(),
  /** Named Antigravity agent passed via `--agent`. */
  agent: configStringSchema.optional(),
  /** Extra workspace directories passed via `--add-dir`. */
  additionalDirectories: z.array(configStringSchema).optional(),
  /** Whether to load Antigravity's built-in default customizations (`--include-default-customizations`). */
  includeDefaultCustomizations: z.boolean().optional(),
};

const fields = { ...portableFields, ...localFields };

export const configSchemas = {
  install: z.strictObject(fields),
  run: z.strictObject(fields),
  snapshot: snapshotConfigSchema(portableFields, localFields),
};

export type AgyProviderDefaults = z.output<typeof configSchemas.install>;

export function parseAgyConfigStrict(
  raw: Record<string, unknown>,
  scope: ProviderConfigScope = 'install'
): AgyProviderDefaults {
  const parsed = configSchemas[scope].safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = [
      ...issue.path,
      ...(issue.code === 'unrecognized_keys' ? [issue.keys[0]] : []),
    ].join('.');
    throw new InvalidProviderRunConfigError(
      path,
      issue.code === 'unrecognized_keys' ? 'unknown provider setting' : issue.message
    );
  }
  return parsed.data;
}

/** Lenient runtime parser: drops invalid keys so malformed config never crashes a turn. */
export function parseAgyConfig(raw: Record<string, unknown>): AgyProviderDefaults {
  const candidate: Record<string, unknown> = {};
  for (const key of Object.keys(fields)) {
    if (Object.hasOwn(raw, key)) candidate[key] = raw[key];
  }
  const full = configSchemas.install.safeParse(candidate);
  if (full.success) return full.data;
  const pruned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(candidate)) {
    const check = configSchemas.install.safeParse({ [key]: value });
    if (check.success) pruned[key] = value;
  }
  return configSchemas.install.parse(pruned);
}
