# `@archon/provider-agy`

Archon provider plugin for the [Antigravity CLI](https://antigravity.google/product/antigravity-cli) (`agy`).

## How it works

- Speaks Antigravity's native Agent Client Protocol server (`agy acp --stdio`) over JSON-RPC 2.0.
- Enforces workflow `allowed_tools` / `denied_tools` through two channels: the ACP client answers `session/request_permission` from the node's tool policy, and an ephemeral per-turn `.agents/hooks.json` bundle (mounted via `--add-dir`, removed at turn end) checks every tool before it runs. Neither channel touches the user's git workspace.
- Maps workflow `hooks:` events to Antigravity lifecycle hooks (`PreToolUse`, `PostToolUse`, `SessionStart`, `UserPromptSubmit` → `PreInvocation`, `Stop`); events with no Antigravity equivalent are skipped with a warning.
- Preserves native Antigravity authentication (`agy` / `agy acp --login`), user settings, and workspace guidance (`AGENTS.md` / `GEMINI.md`).
- Adds no MCP servers, skills or plugins. `agy` still loads its user-global customizations from `~/.gemini/config`, so a node that names one of those capabilities is refused by the engine.

## Install

`archon provider add agy` in a release install, or use the bundled source plugin in a checkout/Docker image. Archon does not install `agy`: put it on `PATH`, or set `agyBinaryPath`.

## Configuration

Under `assistants.agy` in `.archon/config.yaml`:

- `model`: Model family (e.g. `gemini-3.8-flash`) or full model id (e.g. `gemini-3.8-flash-high`).
- `effort`: Reasoning depth (`low`, `medium`, `high`, `xhigh`).
- `mode`: Execution mode (`default`, `accept-edits`, `plan`).
- `sandbox`: Enable agy's OS terminal sandbox (`--sandbox`).
- `skipPermissions`: Pass `--dangerously-skip-permissions`, so `agy` asks about no tool
  call. Off by default. The node's tool policy is still enforced: it reaches `agy` as a
  `PreToolUse` hook, and `agy` honours a hook denial with the flag set (checked against
  1.5.14 and 1.5.15). Only the CLI's own prompt goes away — for a node that declares no tool
  policy, the flag then approves everything.
- `agyBinaryPath`: Explicit path to the `agy` executable (local-only, omitted from run snapshots).
- `agent`: Named Antigravity agent (`--agent`).
- `additionalDirectories`: Extra workspace directories (`--add-dir`).
- `includeDefaultCustomizations`: Pass `false` to disable Antigravity's built-in default customizations.

## Notes

- `sandbox:` on a workflow node is Claude's object form and is not supported; the engine warns and ignores it. Use `assistants.agy.sandbox`.
- Structured output is best-effort: the schema is appended to the prompt, the reply is parsed and repaired, and Archon validates it before handing it to the next node.
- An exhausted subscription window is a typed quota failure, not a content problem: `agy` completes the turn with a notice such as `⚠ Individual quota reached. … Resets in 2m31s.`, which the provider reports as `quota_exhausted` with that reset so the run pauses and continues instead of failing `schema_unmet`.
- ACP reports token usage and stop reasons, but no monetary cost and no turn count.
