import { spawn } from "node:child_process";
import { setting } from "../lib/settings.mjs";
import { readJson, writeJson } from "../lib/store.mjs";

const CACHE_FILE = "codex-limits.json";
const REFETCH_AFTER_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 20 * 1000;
const MAX_BYTES = 1024 * 1024;
const MAX_WINDOWS = 4;
const READ_ID = 2;
const REQUESTS = [
  { jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "herdr-pulse", version: "1" } } },
  { jsonrpc: "2.0", method: "initialized" },
  { jsonrpc: "2.0", id: READ_ID, method: "account/rateLimits/read" },
];
const ENV_EXACT = new Set(["HOME", "USER", "LOGNAME", "PATH", "SHELL", "TMPDIR", "TERM", "LANG", "SSH_AUTH_SOCK"]);
const ENV_PREFIX = ["LC_", "XDG_", "CODEX_"];

export const codexUsageEnabled = () => setting("usage.codex") === true;

function codexEnv(base) {
  const env = {};
  for (const [key, value] of Object.entries(base)) {
    if (ENV_EXACT.has(key) || ENV_PREFIX.some((prefix) => key.startsWith(prefix))) env[key] = value;
  }
  return env;
}

export function windowLabel(minutes) {
  if (!Number.isFinite(minutes) || minutes <= 0) return "usage";
  if (minutes === 10080) return "weekly";
  if (minutes < 1440) return "session";
  return `${Math.round(minutes / 1440)} days`;
}

export function parseCodexLimits(result) {
  const windows = [];
  for (const key of ["primary", "secondary"]) {
    const entry = result?.rateLimits?.[key];
    if (!entry || typeof entry !== "object" || !Number.isFinite(entry.usedPercent)) continue;
    windows.push({
      label: windowLabel(entry.windowDurationMins),
      percent: Math.max(0, Math.min(100, entry.usedPercent)),
      windowMins: Number.isFinite(entry.windowDurationMins) && entry.windowDurationMins > 0 ? entry.windowDurationMins : null,
      resetsAt: Number.isFinite(entry.resetsAt) && entry.resetsAt > 0 ? new Date(entry.resetsAt * 1000).toISOString() : null,
    });
  }
  return windows;
}

function validWindows(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((window) => typeof window?.label === "string" && window.label.length <= 12 && Number.isFinite(window.percent))
    .map((window) => ({ label: window.label, percent: window.percent, resetsAt: typeof window.resetsAt === "string" ? window.resetsAt : null, windowMins: Number.isFinite(window.windowMins) && window.windowMins > 0 ? window.windowMins : null }))
    .slice(0, MAX_WINDOWS);
}

function readRateLimits() {
  return new Promise((resolve, reject) => {
    const posix = process.platform !== "win32";
    const child = spawn("codex", ["app-server"], { env: codexEnv(process.env), detached: posix, stdio: ["pipe", "pipe", "ignore"] });
    let buffer = "";
    let size = 0;
    let done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        if (posix && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(Object.assign(new Error("codex usage timed out"), { timedOut: true })), TIMEOUT_MS);
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      size += Buffer.byteLength(chunk);
      if (size > MAX_BYTES) return finish(new Error("codex usage unavailable"));
      buffer += chunk;
      let newline;
      while (!done && (newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message?.id === READ_ID) finish(null, message.error ? { error: true } : (message.result ?? null));
      }
    });
    child.on("error", (error) => finish(error));
    child.on("close", () => finish(new Error("codex usage unavailable")));
    child.stdin.on("error", () => {});
    child.stdin.write(REQUESTS.map((request) => `${JSON.stringify(request)}\n`).join(""));
  });
}

export function createCodexLimitsSource() {
  const stored = readJson(CACHE_FILE, {});
  const cache = { windows: validWindows(stored?.windows), fetchedAt: Number.isFinite(stored?.fetchedAt) ? stored.fetchedAt : 0 };
  let pending = null;
  let error = null;
  let nextAt = 0;

  async function fetchLimits() {
    let result;
    try {
      result = await readRateLimits();
    } catch (failure) {
      if (failure?.code !== "ENOENT") throw new Error(failure?.timedOut ? "codex usage timed out" : "codex usage unavailable");
      result = null;
    }
    if (result?.error) throw new Error("codex usage unavailable");
    cache.windows = parseCodexLimits(result);
    cache.fetchedAt = cache.windows.length ? Date.now() : 0;
    writeJson(CACHE_FILE, cache);
  }

  return {
    windows: () => (codexUsageEnabled() ? cache.windows : []),
    error: () => (codexUsageEnabled() ? error : null),
    loading: () => codexUsageEnabled() && Boolean(pending) && !cache.fetchedAt,
    available: () => codexUsageEnabled() && cache.windows.length > 0,
    sync(onChange, { force = false } = {}) {
      if (pending || !codexUsageEnabled()) return;
      const now = Date.now();
      if (!force && now < nextAt) return;
      nextAt = now + REFETCH_AFTER_MS;
      pending = fetchLimits()
        .then(() => (error = null))
        .catch((failure) => (error = failure.message))
        .finally(() => {
          pending = null;
          onChange();
        });
    },
  };
}
