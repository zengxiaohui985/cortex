export interface SessionIdentity {
  backendId: string;
  model: string;
  workspaceKey: string;
  /** Retained in Phase 3 until live Codex turn/start effort override is verified. */
  effortWord: string;
  clientKeyId: string;
}

export interface SessionHandle {
  readonly id: string;
  readonly poolKey: string;
  readonly createdAt: number;
  lastUsedAt: number;
  interrupted: boolean;
  interrupt(): Promise<void>;
  close(): Promise<void>;
}

export interface SessionLease {
  readonly handle: SessionHandle;
  readonly reused: boolean;
  commit(): void;
  abort(reason?: string): Promise<void>;
}
