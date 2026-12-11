import contract from "./checkin-contract.cjs";
const num = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0;
/** Restrict to the official daily 100-credit, 10:00 UTC+8 activity, never other campaigns. */
export function selectQoderDailyCampaign(body, now = Date.now()) {
  const list = body?.campaigns ?? body?.data?.campaigns;
  if (!Array.isArray(list)) throw Error("invalid_checkin_response");
  const matches = list.filter(
    (c) =>
      c?.actionType === "CLAIM_BENEFIT" &&
      c.benefit?.kind === "CREDITS" &&
      c.benefit.amount === 100 &&
      Number.isSafeInteger(c.startAt) &&
      Number.isSafeInteger(c.endAt) &&
      c.startAt * 1000 <= now &&
      c.endAt * 1000 > now &&
      c.endAt - c.startAt > 23 * 3600 &&
      c.endAt - c.startAt <= 86400 &&
      new Date(c.startAt * 1000).toISOString().slice(11, 16) === "02:00",
  );
  if (matches.length > 1) throw Error("ambiguous_daily_campaign");
  const c = matches[0];
  if (!c) return null;
  const content = (c.placements ?? []).flatMap((p) =>
    Object.values(p?.content ?? {}),
  );
  if (
    !content.some((x) =>
      /^https:\/\/docs\.qoder\.com\/(?:zh\/)?events\/100credits\/?$/.test(
        x?.detailUrl ?? "",
      ),
    )
  )
    throw Error("unverified_daily_campaign");
  const titles = content.map((x) => x?.title ?? "");
  if (
    !titles.some(
      (t) => typeof t === "string" && /每日|每天|签到|daily|every day/i.test(t),
    )
  )
    throw Error("unverified_daily_campaign");
  if (
    typeof c.campaignId !== "string" ||
    !/^[A-Za-z0-9_-]{1,100}$/.test(c.campaignId) ||
    !["CLAIMABLE", "CLAIMED", "INELIGIBLE"].includes(c.claimStatus)
  )
    throw Error("invalid_checkin_response");
  return c;
}
export function qoderCheckinSnapshot(c, account, now = Date.now()) {
  return {
    account,
    day: contract.day(now),
    activity: c ? "daily:" + c.campaignId : "daily",
    status: !c
      ? "unavailable"
      : c.claimStatus === "CLAIMED"
        ? "claimed"
        : c.claimStatus === "CLAIMABLE"
          ? "available"
          : "unavailable",
    expectedPoints: c ? 100 : null,
    earnedPoints: null,
    ...(!c ? { failureCode: "daily_not_offered" } : {}),
  };
}
export async function queryQoderCheckin(input, io) {
  if (!["status", "claim"].includes(input.action))
    throw Error("invalid_operation");
  const auth = await io.auth();
  const account = contract.identity(input.salt, "qoder", auth.userId);
  contract.expected(account, input);
  const now = () => io.now?.() ?? Date.now();
  const read = async () =>
    selectQoderDailyCampaign(
      await io.request("/sash/api/v1/me/campaigns", "GET", auth),
      now(),
    );
  let campaign = await read();
  const snapshot = qoderCheckinSnapshot(campaign, account, now());
  if (input.action === "status" || snapshot.status !== "available")
    return snapshot;
  // Claim only the uniquely identified daily activity, with the same account and live window.
  const current = await io.auth();
  if (current.userId !== auth.userId) throw Error("checkin_account_changed");
  contract.expected(account, input);
  if (now() >= campaign.endAt * 1000) throw Error("checkin_window_changed");
  const claimedId = campaign.campaignId;
  const result = await io.request(
    "/sash/api/v1/me/campaigns/" + encodeURIComponent(claimedId) + "/claim",
    "POST",
    current,
  );
  campaign = await read();
  if (
    !campaign ||
    campaign.campaignId !== claimedId ||
    campaign.claimStatus !== "CLAIMED"
  )
    throw Error("claim_unconfirmed");
  // Only explicit per-claim amount is counted. Balance differences and advertised rewards are not awards.
  const award = result?.data?.benefit ?? result?.benefit;
  return {
    ...qoderCheckinSnapshot(campaign, account, now()),
    earnedPoints:
      award?.kind === "CREDITS" && num(award.amount) ? award.amount : null,
  };
}
