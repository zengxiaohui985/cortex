export type PrivacyRuleId =
  | "api_key_token"
  | "account_password"
  | "phone"
  | "id_card"
  | "email"
  | "bank_card";

export const PRIVACY_RULE_META: ReadonlyArray<{
  id: PrivacyRuleId;
  name: string;
  desc: string;
}> = [
  {
    id: "api_key_token",
    name: "API Key / Token / Secret",
    desc: "sk-*、Bearer 令牌、AccessKey 及常见密钥赋值",
  },
  {
    id: "account_password",
    name: "账号密码",
    desc: "数据库连接串与环境变量默认密码（跳过纯 ${VAR} 占位符）",
  },
  {
    id: "phone",
    name: "手机号",
    desc: "中国大陆及常见国际手机号格式",
  },
  {
    id: "id_card",
    name: "身份证号",
    desc: "18 位居民身份证号码（含校验位识别）",
  },
  {
    id: "email",
    name: "邮箱",
    desc: "电子邮箱地址",
  },
  {
    id: "bank_card",
    name: "银行卡号",
    desc: "常见银行卡号段与 Luhn 校验",
  },
];

export interface PrivacySettings {
  enabled: boolean;
  rules: Record<PrivacyRuleId, boolean>;
}

export interface PrivacyHit {
  id: PrivacyRuleId;
  label: string;
  count: number;
}

export function defaultPrivacySettings(): PrivacySettings {
  return {
    enabled: true,
    rules: {
      api_key_token: true,
      account_password: true,
      phone: true,
      id_card: true,
      email: true,
      bank_card: true,
    },
  };
}
