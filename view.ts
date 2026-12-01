import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { TodoItem, TodoStatus } from "./state.ts";

export const MAX_WIDGET_ITEMS = 6;

/**
 * Foreground theme tokens used by the todo UI. This is a subset of the host
 * `ThemeColor` tokens, so a host `Theme` satisfies `TodoTheme` structurally.
 */
export type TodoThemeToken = "accent" | "success" | "warning" | "muted" | "dim";

/**
 * Minimal structural view of the host `Theme`. Rendering accepts `undefined` so
 * headless callers (and tests) can render plain, unstyled lines.
 */
export interface TodoTheme {
  fg(token: TodoThemeToken, text: string): string;
  bold(text: string): string;
}

/** Model-facing status labels (used in tool output text, not in the widget). */
export const STATUS_LABELS: Record<TodoStatus, string> = {
  pending: "[待办]",
  in_progress: "[进行中]",
  completed: "[已完成]",
  cancelled: "[已取消]",
  blocked: "[已阻塞]",
};

/** Glyphs shared by the widget and the /todos dialog. */
export const STATUS_GLYPHS: Record<TodoStatus, string> = {
  pending: "○",
  in_progress: "◐",
  completed: "✓",
  cancelled: "⊘",
  blocked: "✖",
};

const STATUS_TOKENS: Record<TodoStatus, TodoThemeToken> = {
  pending: "muted",
  in_progress: "accent",
  completed: "success",
  cancelled: "dim",
  blocked: "warning",
};

export function sanitizeText(text: string): string {
  if (!text) {
    return "";
  }
  return text
    .replace(/\x1b[\]P_][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "")
    .replace(/(?:\x1b\[|\x9b)[0-9:;<=>?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[X^][^\x1b]*\x1b\\/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/\x1b/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\x00-\x1f\x7f-\x9f]/g, "")
    .replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, "")
    .trim();
}

export function formatStatusLabel(status: string): string {
  if (status in STATUS_LABELS) {
    return STATUS_LABELS[status as TodoStatus];
  }
  return `[${sanitizeText(status)}]`;
}

export function truncateText(text: string, maxWidth: number = 80): string {
  if (maxWidth <= 0) {
    return "";
  }
  return truncateToWidth(text, maxWidth, "...");
}

function paint(theme: TodoTheme | undefined, token: TodoThemeToken, text: string): string {
  if (!theme || text.length === 0) {
    return text;
  }
  return theme.fg(token, text);
}

function paintBold(theme: TodoTheme | undefined, text: string): string {
  if (!theme || text.length === 0) {
    return text;
  }
  return theme.bold(text);
}

function statusGlyph(status: TodoStatus): string {
  return STATUS_GLYPHS[status] ?? "○";
}

function statusToken(status: TodoStatus): TodoThemeToken {
  return STATUS_TOKENS[status] ?? "muted";
}

/** Pure presentation state: never persisted in the task snapshot. */
export interface TodoViewOptions {
  collapsed?: boolean;
}

function rail(theme?: TodoTheme): string {
  return paint(theme, "dim", "│") + " ";
}

function summarizeTodoCounts(items: readonly TodoItem[]): {
  completed: number;
  inProgress: number;
  blocked: number;
  cancelled: number;
} {
  let completed = 0;
  let inProgress = 0;
  let blocked = 0;
  let cancelled = 0;
  for (const item of items) {
    if (item.status === "completed") completed++;
    else if (item.status === "in_progress") inProgress++;
    else if (item.status === "blocked") blocked++;
    else if (item.status === "cancelled") cancelled++;
  }
  return { completed, inProgress, blocked, cancelled };
}

function formatProgressSummary(total: number, completed: number, cancelled: number): string {
  if (completed === total) return `${completed}/${total} 全部完成`;
  if (completed + cancelled === total) return `已结束 · ${completed} 项完成 · ${cancelled} 项取消`;
  return `${completed}/${total} 完成`;
}

function renderHeaderLine(items: TodoItem[], maxWidth: number, theme: TodoTheme | undefined, collapsed: boolean): string {
  const { completed, inProgress, blocked, cancelled } = summarizeTodoCounts(items);
  const summary = formatProgressSummary(items.length, completed, cancelled);
  const line = rail(theme) + paint(theme, "muted", `${collapsed ? "▸" : "▾"} 待办 `)
    + paintBold(theme, paint(theme, completed === items.length ? "success" : "accent", summary))
    + (inProgress > 1 ? paint(theme, "accent", ` · ${inProgress} 项进行中`) : "")
    + (blocked ? paint(theme, "warning", ` · ${blocked} 项受阻`) : "")
    + (cancelled && completed + cancelled < items.length ? paint(theme, "dim", ` · ${cancelled} 项取消`) : "");
  const active = collapsed && inProgress === 1 ? items.find(item => item.status === "in_progress") : undefined;
  const activeText = active ? ` · ◐ #${active.id} ${sanitizeText(active.text)}` : "";
  const remaining = Math.max(0, maxWidth - visibleWidth(line));
  const activePart = activeText && remaining > 3 ? truncateText(activeText, remaining) : "";
  const hint = ` · Alt+T ${collapsed ? "展开" : "折叠"}`;
  // Preserve counts and warnings before the optional keyboard hint.
  return truncateText(line + paint(theme, "accent", activePart) + (visibleWidth(line + activePart + hint) <= maxWidth ? paint(theme, "dim", hint) : ""), maxWidth);
}

function renderTaskLines(item: TodoItem, idWidth: number, maxWidth: number, theme?: TodoTheme, wrap = false): string[] {
  const prefix = rail(theme) + paint(theme, statusToken(item.status), statusGlyph(item.status)) + " "
    + paint(theme, "dim", `#${item.id}`.padEnd(idWidth)) + " ";
  const indent = rail(theme) + " ".repeat(idWidth + 3);
  const style = (text: string): string => item.status === "in_progress"
    ? paintBold(theme, paint(theme, "accent", text))
    : item.status === "completed" ? paint(theme, "muted", text)
      : item.status === "cancelled" ? paint(theme, "dim", text) : text;
  const title = sanitizeText(item.text);
  const chunks = wrap ? wrapTextWithAnsi(title, Math.max(1, maxWidth - visibleWidth(prefix))) : [title];
  const lines = chunks.map((chunk, i) => truncateText((i ? indent : prefix) + style(chunk), maxWidth));
  if (item.status === "blocked" && item.reason) {
    const reason = sanitizeText(item.reason);
    const reasonPrefix = indent + paint(theme, "warning", "└ ");
    const chunks = wrap ? wrapTextWithAnsi(reason, Math.max(1, maxWidth - visibleWidth(reasonPrefix))) : [reason];
    chunks.forEach((chunk, i) => lines.push(truncateText(
      (i ? indent + "  " : reasonPrefix) + paint(theme, "warning", chunk), maxWidth)));
  }
  return lines;
}

export function renderWidgetLines(
  items: TodoItem[],
  maxWidth: number = 80,
  theme?: TodoTheme,
  options: TodoViewOptions = {}
): string[] | undefined {
  if (items.length === 0) return undefined;
  if (maxWidth <= 0) return [];
  const lines = [renderHeaderLine(items, maxWidth, theme, options.collapsed === true)];
  if (options.collapsed) return lines;
  const idWidth = Math.max(...items.map(item => String(item.id).length)) + 1;
  const priority: Record<TodoStatus, number> = { in_progress: 0, blocked: 1, pending: 2, completed: 3, cancelled: 4 };
  const shown: TodoItem[] = [];
  let taskLines = 0;
  for (const item of [...items].sort((a, b) => priority[a.status] - priority[b.status] || a.id - b.id)) {
    const cost = item.status === "blocked" && item.reason ? 2 : 1;
    if (shown.length >= MAX_WIDGET_ITEMS || taskLines + cost > 6) continue;
    shown.push(item);
    taskLines += cost;
  }
  shown.sort((a, b) => a.id - b.id);
  for (const item of shown) lines.push(...renderTaskLines(item, idWidth, maxWidth, theme));
  const hidden = items.length - shown.length;
  const hint = hidden ? `另有 ${hidden} 项 · /todos 查看全部` : "/todos 查看详情";
  lines.push(truncateText(rail(theme) + paint(theme, "dim", hint), maxWidth));
  return lines;
}

/** Full, wrapped text for the read-only scrollable details view. */
export function renderTodoDetailLines(items: TodoItem[], maxWidth: number, theme?: TodoTheme): string[] {
  if (maxWidth <= 0) return [];
  if (!items.length) return [truncateText("暂无待办事项", maxWidth)];
  const idWidth = Math.max(...items.map(item => String(item.id).length)) + 1;
  return items.flatMap(item => renderTaskLines(item, idWidth, maxWidth, theme, true));
}

/** Read-only dialog title for the /todos command. */
export function formatTodoDialogTitle(items: TodoItem[]): string {
  if (items.length === 0) {
    return "待办事项 · 暂无任务 (按 ESC 退出)";
  }
  const { completed, inProgress, cancelled } = summarizeTodoCounts(items);
  const summary = formatProgressSummary(items.length, completed, cancelled);
  return `待办事项 · ${summary}${inProgress > 1 ? ` · ${inProgress} 项进行中` : ""}${cancelled && completed + cancelled < items.length ? ` · ${cancelled} 项取消` : ""} (按 ESC 退出)`;
}

/** Plain, model-facing list with explicit status labels. */
export function formatTodoList(items: TodoItem[]): string[] {
  if (items.length === 0) {
    return ["(暂无待办事项)"];
  }

  return items.map((item) => {
    let row = `#${item.id} ${formatStatusLabel(item.status)} ${sanitizeText(item.text)}`;
    if (item.status === "blocked" && item.reason) {
      row += ` (原因: ${sanitizeText(item.reason)})`;
    }
    return row;
  });
}

export function formatToolSummary(items: TodoItem[]): string {
  if (items.length === 0) {
    return "Todo list is empty.";
  }
  const lines = formatTodoList(items);
  return lines.join("\n");
}
