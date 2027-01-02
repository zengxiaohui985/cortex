import { computeQuotaScore, type ChannelQuota, type ChannelRegistryReader } from "@cortex/contracts";

export { computeQuotaScore };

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
