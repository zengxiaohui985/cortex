import {
  CortexError,
  type AuthStatus,
  type Backend,
  type BackendAdmin,
  type CanonicalEvent,
  type ChannelDescriptor,
  type ChannelQuota,
  type CheckinOutcome,
  type ModelDescriptor,
  type ProbeResult,
  type ResolvedBackendRequest,
} from "@cortex/contracts";

const UNADAPTED_SPECS: ChannelDescriptor[] = [
  {
    id: "qoder",
    catalogId: "qoder",
    name: "Qoder",
    family: "ACP",
    singleton: true,
    supportedPresets: ["raw", "enhanced"],
    toolPolicies: ["nativeHttp"],
    hostExec: false,
    nativeHttp: true,
    checkinMode: "auto",
    filterSelfSkills: false,
    icon: "qwen-color.svg",
  },
];

export class BuiltinCatalogBackend implements Backend, BackendAdmin {
  readonly descriptor: ChannelDescriptor;

  constructor(descriptor: ChannelDescriptor) {
    this.descriptor = descriptor;
  }

  async probe(): Promise<ProbeResult> {
    return { ok: false, latencyMs: 0, message: "真实适配器尚未接入" };
  }

  async getAuthStatus(): Promise<AuthStatus> {
    return { authenticated: false, accountLabel: "待接入真实适配器" };
  }

  async getQuota(): Promise<ChannelQuota> {
    return { type: "usage_only", label: "待接入", detail: "尚未接入真实额度接口" };
  }

  async listCatalogModels(): Promise<ModelDescriptor[]> {
    return [];
  }

  async runCheckin(): Promise<CheckinOutcome> {
    return {
      status: "failed",
      final: false,
      detail: { reason: "adapter_not_implemented" },
    };
  }

  async *execute(_resolved: ResolvedBackendRequest): AsyncIterable<CanonicalEvent> {
    throw new CortexError(
      "channel_unavailable",
      `渠道「${this.descriptor.name}」的真实适配器尚未接入`,
      { httpStatus: 503, retryable: false },
    );
  }
}

export function createBuiltinCatalogBackends(): BuiltinCatalogBackend[] {
  return UNADAPTED_SPECS.map((d) => new BuiltinCatalogBackend(d));
}
