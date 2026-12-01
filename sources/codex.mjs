import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setting } from "../lib/settings.mjs";
import { isoDay, quartileLevels, readJson, writeJson } from "../lib/store.mjs";
import { readCompleteLines } from "./claude.mjs";
import { createCodexLimitsSource } from "./codex-limits.mjs";

const SCAN_FILE = "codex-scan.json";
const HISTORY_FILE = "codex-history.json";
const RESCAN_AFTER_MS = 30 * 1000;
const MAX_FILES = 5000;
const MAX_TOKENS = 1e12;
const ROLLOUT = /^rollout-[\w.-]{1,200}\.jsonl$/;
const ROOTS = ["sessions", "archived_sessions"];
const MIN_TIME = Date.UTC(2000, 0, 1);
const DAY_MS = 24 * 3600 * 1000;

const num = (value) => (Number.isFinite(value) && value > 0 ? Math.min(value, MAX_TOKENS) : 0);

export function codexHome() {
  const value = process.env.CODEX_HOME;
  if (typeof value === "string" && value.trim() && path.isAbsolute(value.trim())) return value.trim();
  return path.join(os.homedir(), ".codex");
}

function listRollouts() {
  const byName = new Map();
  for (const root of ROOTS) {
    const dir = path.join(codexHome(), root);
    let names = [];
    try {
      names = fs.readdirSync(dir, { recursive: true });
    } catch {
      continue;
    }
    names = names.filter((name) => ROLLOUT.test(path.basename(name))).sort().reverse();
    for (const name of names) {
      const base = path.basename(name);
      if (!byName.has(base) && byName.size < MAX_FILES) byName.set(base, path.join(dir, name));
    }
  }
  return byName;
}

function addTokens(lines, tracker, days) {
  for (const line of lines) {
    if (!line.includes('"token_count"')) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (record?.type !== "event_msg" || record.payload?.type !== "token_count") continue;
    const total = record.payload.info?.total_token_usage;
    const when = new Date(record.timestamp);
    const time = when.getTime();
    if (!total || typeof total !== "object" || Number.isNaN(time) || time < MIN_TIME || time > Date.now() + DAY_MS) continue;
    const fresh = Math.max(0, num(total.total_tokens) - num(total.cached_input_tokens));
    if (fresh <= tracker.t) continue;
    const day = isoDay(when);
    days[day] = (days[day] || 0) + fresh - tracker.t;
    tracker.t = fresh;
  }
}

export function createCodexSource() {
  const history = readJson(HISTORY_FILE, { days: {} });
  if (!history.days || typeof history.days !== "object") history.days = {};
  let levelOf = quartileLevels(Object.values(history.days));
  let scannedAt = 0;
  const limits = createCodexLimitsSource();
  const enabled = () => setting("usage.codex") === true;

  function scan() {
    const previous = readJson(SCAN_FILE, {});
    const known = previous.files && typeof previous.files === "object" ? previous.files : {};
    const days = previous.days && typeof previous.days === "object" ? { ...previous.days } : {};
    const files = {};
    let changed = false;
    for (const [name, file] of listRollouts()) {
      const before = known[name];
      try {
        const info = fs.lstatSync(file);
        if (!info.isFile()) continue;
        if (before && before.o === info.size) {
          files[name] = before;
          continue;
        }
        const from = before && before.o < info.size ? before.o : 0;
        const tracker = { t: Number.isFinite(before?.t) ? before.t : 0 };
        const { lines, consumed } = readCompleteLines(file, from, info.size);
        addTokens(lines, tracker, days);
        files[name] = { o: from + consumed, t: tracker.t };
        changed = true;
      } catch {
        if (before) files[name] = before;
      }
    }
    changed ||= Object.keys(known).some((name) => !(name in files));
    if (!changed) return;
    for (const [day, tokens] of Object.entries(days)) history.days[day] = Math.max(history.days[day] || 0, tokens);
    levelOf = quartileLevels(Object.values(history.days));
    writeJson(SCAN_FILE, { files, days });
    writeJson(HISTORY_FILE, history);
  }

  return {
    name: "codex",
    title: () => "codex",
    value: (day) => history.days[day] || 0,
    level: (day) => levelOf(history.days[day] || 0),
    formatTotal: (total) => `${Math.round(total).toLocaleString("en-US")} tokens`,
    status: () => null,
    limits,
    enabled,
    available: () => enabled() && (Object.keys(history.days).length > 0 || limits.available()),
    sync(start, end, onChange, { force = false } = {}) {
      if (!enabled()) return;
      limits.sync(onChange, { force });
      if (!force && Date.now() - scannedAt < RESCAN_AFTER_MS) return;
      scannedAt = Date.now();
      try {
        scan();
      } catch {}
      onChange();
    },
  };
}
