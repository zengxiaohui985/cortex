export class BackendError extends Error {
  code: string;
  reason?: string;
  completionKnown: boolean;
  retryable: boolean;
  diagnostics: Record<string, number>;
  // Internal lifecycle signal, never a timeout-based confirmation or wire field.
  cleanupPending?: Promise<void>;
  constructor(
    code: string,
    message: string,
    reason?: string,
    options: {
      completionKnown?: boolean;
      retryable?: boolean;
      diagnostics?: Record<string, number>;
    } = {},
  ) {
    super(message);
    this.code = code;
    this.reason = reason;
    this.completionKnown = options.completionKnown === true;
    this.retryable = options.retryable === true;
    this.diagnostics = options.diagnostics ?? {};
  }
}
