const { createHmac } = require("node:crypto");
const points = (v) =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
const day = (date = Date.now()) =>
  new Date(date + 8 * 3600000).toISOString().slice(0, 10);
function identity(salt, provider, id) {
  if (
    typeof salt !== "string" ||
    !/^[a-f0-9]{64}$/.test(salt) ||
    typeof id !== "string" ||
    !id
  )
    throw Error("invalid_checkin_identity");
  return createHmac("sha256", salt)
    .update(provider + ":" + id)
    .digest("hex");
}
function expected(account, input) {
  if (input.expectedDay && input.expectedDay !== day())
    throw Error("checkin_day_changed");
  if (input.expectedAccount && input.expectedAccount !== account)
    throw Error("checkin_account_changed");
}
function workBuddySnapshot(raw, account, date = Date.now()) {
  if (
    !raw ||
    typeof raw.active !== "boolean" ||
    typeof raw.today_checked_in !== "boolean"
  )
    throw Error("invalid_checkin_response");
  return {
    account,
    day: day(date),
    activity: "daily",
    status: raw.today_checked_in
      ? "claimed"
      : raw.active
        ? "available"
        : "unavailable",
    expectedPoints: points(raw.today_credit ?? raw.daily_credit),
    earnedPoints: null,
  };
}
function miniMaxSnapshot(panel, account, date = Date.now()) {
  if (!panel || !Array.isArray(panel.days))
    throw Error("invalid_checkin_response");
  const today = panel.days.find((x) => x.is_today === true);
  const status = today?.status;
  // Installed official enum: Upcoming=1, Claimable=2, Claimed=3, Disabled=4.
  if (today && ![1, 2, 3, 4].includes(status))
    throw Error("invalid_checkin_state");
  return {
    account,
    day: day(date),
    activity: "daily",
    status:
      status === 3 ? "claimed" : status === 2 ? "available" : "unavailable",
    expectedPoints: today ? points(today.points) : null,
    earnedPoints: null,
  };
}
function traeSnapshot(raw, account, date = Date.now()) {
  const data = raw?.data ?? raw;
  if (typeof data?.enable !== "boolean" || typeof data.checked_in !== "boolean")
    throw Error("invalid_checkin_response");
  return {
    account,
    day: day(date),
    activity: "daily",
    status: data.checked_in
      ? "claimed"
      : data.enable
        ? "available"
        : "unavailable",
    expectedPoints: points(data.credits),
    earnedPoints: null,
  };
}
module.exports = {
  points,
  day,
  identity,
  expected,
  workBuddySnapshot,
  miniMaxSnapshot,
  traeSnapshot,
};
