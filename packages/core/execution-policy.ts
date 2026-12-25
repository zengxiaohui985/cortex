/** Adapter registration policy, distinct from official account/model quotas. */
export const executionPolicies = {
  "codex-client": {
    concurrency: "global",
    isolation: "process",
    source: "independent_connections_verified",
  },
  "antigravity-client": {
    concurrency: "global",
    isolation: "cascade",
    source: "request_scoped_cascades",
  },
  "phanthy-client": {
    concurrency: "global",
    isolation: "process",
    source: "official_cli_acp_tool_denied_session",
  },
  "workbuddy-client": {
    concurrency: "global",
    isolation: "process",
    source: "official_sidecar_owned_runtime",
  },
  "codebuddy-intl-client": {
    concurrency: "global",
    isolation: "process",
    source: "official_cli_isolated_intl_runtime",
  },
  "trae-client": {
    concurrency: "global",
    isolation: "thread",
    source: "official_cli_app_server",
  },
  "minimax-client": {
    concurrency: "global",
    isolation: "process",
    source: "official_cli_exec_per_turn_resumable_session",
  },
  "trae-direct-client": {
    concurrency: "global",
    isolation: "request",
    source: "trae_direct_upstream_http_single_account",
  },
  "qoder-client": {
    concurrency: "global",
    isolation: "process",
    source: "official_desktop_bundled_worker_per_conversation",
  },
  "lobsterai-client": {
    concurrency: "global",
    isolation: "request",
    source: "official_desktop_token_proxy",
  },
  "doubao-client": {
    concurrency: "global",
    isolation: "process",
    source: "official_cli_acp_per_session_and_isolated_image_batch",
  },
} as const;
export function executionBackendLimits() {
  return Object.fromEntries(
    Object.entries(executionPolicies).flatMap(([backend, policy]) =>
      typeof policy.concurrency === "number"
        ? [[backend, policy.concurrency]]
        : [],
    ),
  );
}
