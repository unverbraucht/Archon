import type { EffortRung, ProviderCapabilities } from '@archon/provider-contract';

/** Reasoning effort levels supported by Antigravity ACP `thought_level`. */
export const AGY_EFFORTS = [
  'low',
  'medium',
  'high',
  'xhigh',
] as const satisfies readonly EffortRung[];

export type AgyEffort = (typeof AGY_EFFORTS)[number];

/** Execution modes supported by Antigravity ACP `mode` config option. */
export const AGY_MODES = ['default', 'accept-edits', 'plan'] as const;

export type AgyMode = (typeof AGY_MODES)[number];

/**
 * Built-in Antigravity CLI tool names reported by `agy acp` to hooks and permission
 * requests. File work is `read_file` / `write_file` / `edit_file`; the legacy
 * `view_file` / `write_to_file` / `replace_file_content` spellings are not emitted and
 * would silently match nothing in `allowed_tools` / `denied_tools`.
 * Used for advisory validation of workflow `allowed_tools` / `denied_tools`.
 */
export const AGY_KNOWN_TOOL_NAMES = [
  'ask_custom_permission',
  'ask_permission',
  'ask_question',
  'browser_click_element',
  'browser_drag_pixel_to_pixel',
  'browser_get_dom',
  'browser_get_network_request',
  'browser_input',
  'browser_list_network_requests',
  'browser_mouse_down',
  'browser_mouse_up',
  'browser_move_mouse',
  'browser_press_key',
  'browser_refresh_page',
  'browser_resize_window',
  'browser_scroll',
  'browser_scroll_dom',
  'browser_select_option',
  'browser_subagent',
  'call_mcp_tool',
  'capture_browser_console_logs',
  'capture_browser_screenshot',
  'click_browser_pixel',
  'command_status',
  'define_subagent',
  'delete_knowledge',
  'edit_file',
  'execute_browser_javascript',
  'find_by_name',
  'finish',
  'generate_image',
  'grep_search',
  'invoke_subagent',
  'list_browser_pages',
  'list_dir',
  'list_permissions',
  'list_plugin_accounts',
  'list_resources',
  'manage_inbox',
  'manage_subagents',
  'manage_task',
  'notebook_edit',
  'notebook_execution',
  'open_browser_url',
  'read_browser_page',
  'read_file',
  'read_resource',
  'read_url_content',
  'run_command',
  'run_workflow',
  'schedule',
  'search_marketplace',
  'search_web',
  'sed_file',
  'send_command_input',
  'send_message',
  'wait',
  'wait_5_seconds',
  'write_file',
] as const;

/**
 * Antigravity CLI (`agy`) provider capabilities.
 *
 * Every flag matches behavior enforced end-to-end by `AgyProvider`:
 * - `hooks` and `toolRestrictions` are enforced through ephemeral per-turn
 *   Antigravity `hooks.json` bundles mounted via `--add-dir` and through the ACP
 *   `session/request_permission` responses derived from the node's tool policy.
 * - `mcp`, `skills`, and `plugins` remain `false` because `agy` loads user-global
 *   customizations from `~/.gemini/config/` without a strict node-only isolation flag.
 * - `sandbox` remains `false`: the workflow `sandbox:` field is Claude's object form,
 *   while `agy` only has an install-level `--sandbox` toggle (`assistants.agy.sandbox`).
 */
export const AGY_CAPABILITIES: ProviderCapabilities = {
  backgroundWork: 'unobserved',
  sessionResume: true,
  mcp: false,
  hooks: true,
  skills: false,
  plugins: false,
  agents: false,
  toolRestrictions: true,
  knownToolNames: AGY_KNOWN_TOOL_NAMES,
  structuredOutput: 'best-effort',
  structuredOutputCorrection: 'fresh-session',
  requiresAllPropertiesRequired: false,
  envInjection: true,
  costControl: false,
  costReporting: false,
  tokenReporting: true,
  stopReasonReporting: true,
  turnCountReporting: false,
  resolvedModelReporting: true,
  effortControl: true,
  fallbackModel: false,
  sandbox: false,
  settingSources: false,
  nativeTools: false,
  containerExec: false,
};
