const PRIOR = 0.2;
const SETTLE = 0.25;
const OVER = 105;
const UNDER = 80;
const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;

export const WINDOW_MS = { session: 5 * HOUR_MS, weekly: 7 * DAY_MS };

function duration(ms) {
  const minutes = Math.max(1, Math.round(ms / 60000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  return hours > 0 ? `${hours}h ${rest}m` : `${rest}m`;
}

export function paceOf(percent, resetsAt, windowMs, now = Date.now()) {
  if (!Number.isFinite(windowMs) || windowMs <= 0 || !Number.isFinite(percent)) return null;
  const left = (typeof resetsAt === "string" ? Date.parse(resetsAt) : NaN) - now;
  if (!Number.isFinite(left) || left <= 0) return null;
  const elapsed = Math.min(1, Math.max(0, 1 - left / windowMs));
  const used = Math.min(1, Math.max(0, percent / 100));
  const prior = PRIOR * Math.max(0, 1 - elapsed / SETTLE);
  const projected = prior + elapsed > 0 ? (used + prior) / (elapsed + prior) : used;
  const pct = Math.round(projected * 100);
  const status = used >= 1 || pct > OVER ? "over" : pct < UNDER ? "under" : "on";
  let text;
  if (used >= 1) text = "limit hit";
  else if (status === "over") {
    const rate = (projected - used) / (1 - elapsed);
    text = rate > 0 ? `slow · out ${duration(((1 - used) / rate) * windowMs)}` : "slow down";
  } else text = status === "under" ? "speed up" : "on pace";
  return { status, projected: pct, text };
}
