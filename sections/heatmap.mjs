import { paceOf, WINDOW_MS } from "../lib/pace.mjs";
import { setting } from "../lib/settings.mjs";
import { addDays, eachDay, isoDay } from "../lib/store.mjs";
import { color, MARGIN, PAD, RESET, THEME } from "../lib/term.mjs";
import { createClaudeSource } from "../sources/claude.mjs";
import { createCodexSource } from "../sources/codex.mjs";
import { createGithubSource } from "../sources/github.mjs";

const PALETTE = [THEME.empty, "#26334f", "#3b598d", "#5b88d6", "#a6c1f2"];
const CELL = "\u{1FB39}\u{1FB13}";
const PITCH = 2;
const LABEL_WIDTH = 5;
const GRID_ROW = 2;
const DAY_LABELS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_STEP_WEEKS = 4;
const TOGGLE_LABEL = "t switch";
const LIMIT_LABEL_WIDTH = 8;
const LIMIT_BAR = "━";
const LIMITS_TICK_MS = 30 * 1000;

function startOfToday() {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

function mondayOf(date) {
  return addDays(date, -((date.getDay() + 6) % 7));
}

function monthHeader(start, weeks) {
  const marks = [];
  for (let w = 0; w < weeks; w++) {
    for (let d = 0; d < 7; d++) {
      const day = addDays(start, 7 * w + d);
      if (day.getDate() === 1) marks.push({ w, month: day.getMonth() });
    }
  }
  if (!marks.length || marks[0].w >= 2) marks.unshift({ w: 0, month: start.getMonth() });
  const cells = Array(weeks * PITCH).fill(" ");
  let lastEnd = -2;
  for (const { w, month } of marks) {
    const at = w * PITCH;
    if (at <= lastEnd + 1 || at + 3 > cells.length) continue;
    [...MONTHS[month]].forEach((ch, i) => (cells[at + i] = ch));
    lastEnd = at + 2;
  }
  return cells.join("").trimEnd();
}

function resetLabel(resetsAt) {
  const at = new Date(Math.round(new Date(resetsAt) / 60000) * 60000);
  const minutes = Math.round((at - Date.now()) / 60000);
  if (!resetsAt || Number.isNaN(minutes) || minutes <= 0) return "not started";
  if (minutes < 60) return `resets in ${minutes}m`;
  if (minutes < 24 * 60) return `resets in ${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `resets ${WEEKDAYS[at.getDay()]} ${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

function limitColor(percent) {
  if (percent >= 90) return THEME.red;
  if (percent >= 70) return THEME.yellow;
  return THEME.blue;
}

const PACE_COLORS = { over: THEME.red, on: THEME.green, under: THEME.yellow };

function limitRow(window) {
  const expired = !window.resetsAt || new Date(window.resetsAt) <= Date.now();
  const percent = expired ? 0 : Math.max(0, Math.min(100, Math.round(window.percent)));
  return { label: window.label, fill: percent, percentText: `${percent}%`, barColor: limitColor(percent), note: resetLabel(window.resetsAt), noteColor: THEME.muted };
}

function paceRow(window) {
  const windowMs = window.windowMins ? window.windowMins * 60000 : WINDOW_MS[window.label];
  const pace = paceOf(window.percent, window.resetsAt, windowMs);
  if (!pace) return null;
  const tint = PACE_COLORS[pace.status];
  return { label: "  pace", fill: Math.min(100, pace.projected), percentText: `~${pace.projected}%`, barColor: tint, note: pace.text, noteColor: tint };
}

function rowLines(rows, columns) {
  const labelWidth = Math.max(LIMIT_LABEL_WIDTH, ...rows.map((row) => row.label.length + 1));
  const percentWidth = Math.max(4, ...rows.map((row) => row.percentText.length));
  const noteWidth = Math.max(...rows.map((row) => row.note.length));
  const barWidth = Math.max(4, columns - MARGIN * 2 - labelWidth - percentWidth - noteWidth - 4);
  return rows.map((row) => {
    const filled = Math.round((row.fill / 100) * barWidth);
    const bar = `${color(row.barColor)}${LIMIT_BAR.repeat(filled)}${color(THEME.empty)}${LIMIT_BAR.repeat(barWidth - filled)}`;
    return `${PAD}${color(THEME.muted)}${row.label.padEnd(labelWidth)}${bar} ${color(THEME.text)}${row.percentText.padStart(percentWidth)}  ${color(row.noteColor)}${row.note}${RESET}`;
  });
}

function limitLines(limits, columns) {
  const windows = limits.windows();
  if (!windows.length) {
    const message = limits.error() ?? (limits.loading() ? "loading plan usage…" : null);
    return message ? ["", `${PAD}${color(THEME.muted)}${message}${RESET}`] : [];
  }
  const showPace = setting("usage.pace");
  const rows = windows.flatMap((window) => [limitRow(window), showPace ? paceRow(window) : null]).filter(Boolean);
  const lines = ["", ...rowLines(rows, columns)];
  const error = limits.error();
  if (error) lines.push(`${PAD}${color(THEME.muted)}${error}${RESET}`);
  return lines;
}

export function createHeatmapSection({ view, save, onChange }) {
  const sources = { github: createGithubSource(), claude: createClaudeSource(), codex: createCodexSource() };
  const tools = [sources.claude, sources.codex];
  let pointer = null;
  let toggleHit = null;
  let columns = (process.stdout.columns || 43) - 3;

  const order = () => Object.keys(sources).filter((id) => id === "github" || sources[id].available());
  function current() {
    const shown = order();
    if (view.sourcePicked && shown.includes(view.source)) return view.source;
    return shown.includes(setting("heatmap.defaultSource")) ? setting("heatmap.defaultSource") : "github";
  }
  const source = () => sources[current()];

  function visibleRange() {
    const weeks = Math.max(4, Math.floor((columns - MARGIN * 2 - LABEL_WIDTH) / PITCH));
    const today = startOfToday();
    const lastMonday = mondayOf(addDays(today, -7 * view.offset));
    const lastSunday = addDays(lastMonday, 6);
    return { weeks, today, start: addDays(lastMonday, -7 * (weeks - 1)), end: lastSunday > today ? today : lastSunday };
  }

  function sync(force = false) {
    const { start, end } = visibleRange();
    source().sync(start, end, onChange, { force });
    for (const tool of tools) if (tool !== source()) tool.sync(start, end, onChange, { force });
  }

  function change(fn) {
    fn();
    view.offset = Math.max(0, view.offset);
    save();
    onChange();
    sync();
  }

  setInterval(() => {
    for (const tool of tools) if (tool.enabled()) tool.limits.sync(onChange);
  }, LIMITS_TICK_MS);

  function switchSource() {
    const shown = order();
    if (shown.length < 2) return;
    change(() => {
      view.source = shown[(shown.indexOf(current()) + 1) % shown.length];
      view.sourcePicked = true;
    });
  }

  function hoverLine(start, end, weeks) {
    if (!pointer) return "";
    const weekday = pointer.row - GRID_ROW;
    const week = Math.floor((pointer.x - MARGIN - LABEL_WIDTH - 1) / PITCH);
    const day = addDays(start, 7 * week + weekday);
    if (weekday < 0 || weekday > 6 || week < 0 || week >= weeks || day > end) return "";
    const label = `${WEEKDAYS[day.getDay()]} ${MONTHS[day.getMonth()]} ${day.getDate()}`;
    return `${PAD}${color(THEME.text)}${source().formatTotal(source().value(isoDay(day)))}${color(THEME.muted)} · ${label}${RESET}`;
  }

  return {
    id: "heatmap",
    flex: false,
    title: () => source().title(),
    status: () => source().status(),

    render(width) {
      columns = width;
      const { weeks, today, start, end } = visibleRange();
      const todayKey = isoDay(today);
      let total = 0;
      eachDay(start, end, (day) => (total += source().value(day)));

      const lines = [hoverLine(start, end, weeks)];
      lines.push(`${PAD}${" ".repeat(LABEL_WIDTH)}${color(THEME.muted)}${monthHeader(start, weeks)}${RESET}`);
      DAY_LABELS.forEach((label, weekday) => {
        let row = `${PAD}${color(THEME.muted)}${label.padStart(3)}${" ".repeat(LABEL_WIDTH - 3)}`;
        for (let w = 0; w < weeks; w++) {
          const day = addDays(start, 7 * w + weekday);
          const key = isoDay(day);
          if (day > end) row += "  ";
          else if (key === todayKey) row += `${color(THEME.green)}${CELL}`;
          else row += `${color(PALETTE[source().level(key)])}${CELL}`;
        }
        lines.push(`${row}${RESET}`);
      });

      lines.push("");
      lines.push(`${PAD}${color(THEME.text)}${source().formatTotal(total)}${RESET}`);
      const legend = PALETTE.map((hex) => `${color(hex)}${CELL}`).join("");
      const legendWidth = MARGIN + 9 + PALETTE.length * PITCH;
      const toggleColumn = Math.max(legendWidth + 2, columns - MARGIN - TOGGLE_LABEL.length);
      if (order().length > 1) {
        lines.push(`${PAD}${color(THEME.muted)}no usage ${legend}${" ".repeat(toggleColumn - legendWidth)}${color(THEME.text)}t${color(THEME.muted)}${TOGGLE_LABEL.slice(1)}${RESET}`);
        toggleHit = { row: lines.length - 1, from: toggleColumn + 1, to: toggleColumn + TOGGLE_LABEL.length };
      } else {
        lines.push(`${PAD}${color(THEME.muted)}no usage ${legend}${RESET}`);
        toggleHit = null;
      }
      if (source().limits) lines.push(...limitLines(source().limits, columns));
      return lines;
    },

    hover(point) {
      pointer = point;
    },

    click(x, row) {
      if (toggleHit && row === toggleHit.row && x >= toggleHit.from && x <= toggleHit.to) switchSource();
    },

    wheel(direction) {
      change(() => (view.offset += direction < 0 ? 1 : -1));
    },

    key(token) {
      if (token === "\x1b[D" || token === "\x1bOD" || token === "h") change(() => (view.offset += 1));
      else if (token === "\x1b[C" || token === "\x1bOC" || token === "l") change(() => (view.offset -= 1));
      else if (token === "[") change(() => (view.offset += MONTH_STEP_WEEKS));
      else if (token === "]") change(() => (view.offset -= MONTH_STEP_WEEKS));
      else if (token === "0" || token === "g") change(() => (view.offset = 0));
      else if (token === "t" || token === "\t") switchSource();
    },

    sync,
  };
}
