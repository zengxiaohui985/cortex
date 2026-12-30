export type CortexErrorCode =
  | "unsupported_platform"
  | "unauthorized"
  | "local_admin_only"
  | "admin_session_invalid"
  | "forbidden_origin"
  | "invalid_request"
  | "invalid_effort"
  | "unsafe_field_path"
  | "config_parse_failed"
  | "not_found"
  | "route_not_found"
  | "workspace_not_allowed"
  | "self_loop_detected"
  | "native_tools_unsupported"
  | "mode_not_supported"
  | "reasoning_effort_unsupported"
  | "context_length_exceeded"
  | "context_overflow"
  | "rate_limited"
  | "auth_required"
  | "channel_unavailable"
  | "channel_cooldown"
  | "desktop_launch_unconfirmed"
  | "session_pool_saturated"
  | "cancelled"
  | "timeout"
  | "upstream_error"
  | "internal_error";

const ERROR_HTTP_MAP: Record<CortexErrorCode, number> = {
  unsupported_platform: 500,
  unauthorized: 401,
  local_admin_only: 403,
  admin_session_invalid: 401,
  forbidden_origin: 403,
  invalid_request: 400,
  invalid_effort: 400,
  unsafe_field_path: 400,
  config_parse_failed: 400,
  not_found: 404,
  route_not_found: 404,
  workspace_not_allowed: 400,
  self_loop_detected: 400,
  native_tools_unsupported: 400,
  mode_not_supported: 400,
  reasoning_effort_unsupported: 400,
  context_length_exceeded: 400,
  context_overflow: 400,
  rate_limited: 429,
  auth_required: 401,
  channel_unavailable: 503,
  channel_cooldown: 503,
  desktop_launch_unconfirmed: 400,
  session_pool_saturated: 503,
  cancelled: 499,
  timeout: 504,
  upstream_error: 502,
  internal_error: 500,
};

export function errorHttpStatus(code: CortexErrorCode): number {
  return ERROR_HTTP_MAP[code] ?? 500;
}

export class CortexError extends Error {
  readonly code: CortexErrorCode;
  readonly httpStatus: number;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(
    code: CortexErrorCode,
    message: string,
    opts?: {
      httpStatus?: number;
      retryable?: boolean;
      details?: Record<string, unknown>;
      cause?: unknown;
    },
  ) {
    super(message, opts?.cause ? { cause: opts.cause } : undefined);
    this.name = "CortexError";
    this.code = code;
    this.httpStatus = opts?.httpStatus ?? errorHttpStatus(code);
    this.retryable =
      opts?.retryable ??
      (code === "rate_limited" ||
        code === "channel_unavailable" ||
        code === "channel_cooldown" ||
        code === "context_overflow" ||
        code === "upstream_error" ||
        code === "timeout");
    this.details = opts?.details;
  }
}

export function errorTypeForStatus(status: number): string {
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 429) return "rate_limit_error";
  if (status >= 400 && status < 500) return "invalid_request_error";
  return "server_error";
}

export function serializeCortexError(err: unknown): {
  status: number;
  body: {
    error: {
      code: CortexErrorCode;
      type: string;
      message: string;
      details?: Record<string, unknown>;
    };
  };
} {
  if (err instanceof CortexError) {
    return {
      status: err.httpStatus,
      body: {
        error: {
          code: err.code,
          type: errorTypeForStatus(err.httpStatus),
          message: err.message,
          ...(err.details ? { details: err.details } : {}),
        },
      },
    };
  }
  return {
    status: 500,
    body: {
      error: {
        code: "internal_error",
        type: "server_error",
        message: "网关内部未预期错误",
      },
    },
  };
}
