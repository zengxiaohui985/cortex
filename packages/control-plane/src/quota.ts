import type { ChannelQuota, ChannelRegistryReader } from "@cortex/contracts";

export function computeQuotaScore(quota: ChannelQuota | null): number {
  if (!quota) return 0.5;
  if (quota.type === "usage_only") return 0.5;
  if (quota.type === "points") {
    if (quota.total === null || quota.total <= 0) {
      return quota.remaining > 0 ? 0.65 : 0;
    }
    const used = quota.used ?? Math.max(0, quota.total - quota.remaining);
    if (used >= quota.total || quota.remaining <= 0) return 0;
    return Number((Math.min(quota.total, quota.remaining) / quota.total).toFixed(3));
  }
  // cycle quota
  if (quota.windows.length === 0) return 0.5;
  const maxUsed = Math.max(...quota.windows.map((w) => w.usedPct));
  if (maxUsed >= 100) return 0;
  return Number(((100 - maxUsed) / 100).toFixed(3));
}

export class QuotaService {
  private readonly registry: ChannelRegistryReader;

  constructor(registry: ChannelRegistryReader) {
    this.registry = registry;
  }

  async getQuota(channelId: string): Promise<ChannelQuota> {
    const admin = this.registry.getAdmin(channelId);
    if (!admin) {
      return { type: "usage_only", label: "暂无额度接口", detail: "渠道未装配" };
    }
    try {
      return await admin.getQuota();
    } catch {
      return { type: "usage_only", label: "暂无额度接口", detail: "查询失败" };
    }
  }
}
