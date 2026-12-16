import { createHash } from "node:crypto";

export const MAX_ITEMS = 20;
export const MAX_TEXT = 160;
export const MAX_REASON = 240;

export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled" | "blocked";

export interface TodoItem {
  id: number;
  text: string;
  status: TodoStatus;
  reason?: string;
}

export interface TodoStateSnapshot {
  version: 1;
  items: TodoItem[];
  stateVersion?: number;
  hash?: string;
}

export interface TodoSetItemInput {
  text: string;
  status?: TodoStatus;
  reason?: string;
}

export interface TodoUpdateItemInput {
  id: number;
  status?: TodoStatus;
  text?: string;
  reason?: string;
}

export interface TodoWriteOptions {
  expectedVersion?: number;
  expectedHash?: string;
}

export interface TodoMutationResult {
  success: boolean;
  error?: string;
  errors?: string[];
}

export function computeStateHash(items: readonly TodoItem[]): string {
  return createHash("sha256").update(JSON.stringify(items)).digest("hex").slice(0, 12);
}

function cloneItems(items: readonly TodoItem[]): TodoItem[] {
  return items.map((item) => ({ ...item }));
}

function formatValidationError(errors: string[]): string {
  return errors.length === 1
    ? errors[0]
    : `Validation failed with ${errors.length} errors: ${errors.join("; ")}`;
}

/** Checks whether two todo item lists are identical in IDs, text, status, and reason. */
export function areTodoItemsEqual(a: readonly TodoItem[], b: readonly TodoItem[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    const itemA = a[i];
    const itemB = b[i];
    if (
      itemA.id !== itemB.id ||
      itemA.text !== itemB.text ||
      itemA.status !== itemB.status ||
      itemA.reason !== itemB.reason
    ) {
      return false;
    }
  }
  return true;
}

function failure(errors: string[]): TodoMutationResult {
  return {
    success: false,
    error: formatValidationError(errors),
    errors,
  };
}

export function isValidStatus(status: unknown): status is TodoStatus {
  return (
    status === "pending" ||
    status === "in_progress" ||
    status === "completed" ||
    status === "cancelled" ||
    status === "blocked"
  );
}

export function validateItemText(text: unknown): { valid: boolean; text?: string; error?: string } {
  if (typeof text !== "string") {
    return { valid: false, error: "Task text must be a string" };
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return { valid: false, error: "Task text cannot be blank" };
  }
  if (trimmed.length > MAX_TEXT) {
    return { valid: false, error: `Task text cannot exceed ${MAX_TEXT} characters` };
  }
  return { valid: true, text: trimmed };
}

export function validateReason(reason: unknown): { valid: boolean; reason?: string; error?: string } {
  if (typeof reason !== "string") {
    return { valid: false, error: "Blocked reason must be a string" };
  }
  const trimmed = reason.trim();
  if (trimmed.length === 0) {
    return { valid: false, error: "Blocked reason cannot be blank" };
  }
  if (trimmed.length > MAX_REASON) {
    return { valid: false, error: `Blocked reason cannot exceed ${MAX_REASON} characters` };
  }
  return { valid: true, reason: trimmed };
}

function normalizeReason(status: TodoStatus, reason: unknown): { valid: boolean; reason?: string; error?: string } {
  if (status === "blocked") return validateReason(reason);
  if (typeof reason === "string" && reason.trim() === "") return { valid: true };
  const result = validateReason(reason);
  return result.valid ? { valid: true } : result;
}

export function validateSnapshotItems(
  items: unknown
): { valid: boolean; items?: TodoItem[]; error?: string; errors?: string[] } {
  if (!Array.isArray(items)) {
    const error = "Items must be an array";
    return { valid: false, error, errors: [error] };
  }
  if (items.length > MAX_ITEMS) {
    const error = `Todo list cannot exceed ${MAX_ITEMS} items`;
    return { valid: false, error, errors: [error] };
  }

  const result: TodoItem[] = [];
  const errors: string[] = [];

  for (let i = 0; i < items.length; i++) {
    const raw = items[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push(`Item at index ${i} is malformed`);
      continue;
    }

    const record = raw as Record<string, unknown>;
    const errorStart = errors.length;
    const rawId = record.id;
    let id: number | undefined;
    let label = `Item at index ${i}`;

    if (typeof rawId === "number" && Number.isInteger(rawId) && rawId === i + 1) {
      id = rawId;
      label = `Item ${rawId}`;
    } else {
      errors.push(`Item at index ${i} must have sequential id ${i + 1}`);
    }

    const textRes = validateItemText(record.text);
    if (!textRes.valid || !textRes.text) {
      errors.push(`${label}: ${textRes.error || "text is invalid"}`);
    }

    const rawStatus = record.status;
    let status: TodoStatus | undefined;
    if (!isValidStatus(rawStatus)) {
      errors.push(`${label} has invalid status '${String(rawStatus)}'`);
    } else {
      status = rawStatus;
      let reason: string | undefined;
      const rawReason = record.reason;

      if (status === "blocked") {
        const reasonRes = normalizeReason(status, rawReason);
        if (!reasonRes.valid || !reasonRes.reason) {
          const detail = rawReason === undefined
            ? "missing non-blank reason"
            : `has invalid reason: ${reasonRes.error ?? "unknown error"}`;
          errors.push(`${label} is blocked but ${detail}`);
        } else {
          reason = reasonRes.reason;
        }
      } else if (rawReason !== undefined) {
        const reasonRes = normalizeReason(status, rawReason);
        if (!reasonRes.valid) {
          errors.push(`${label} has invalid reason: ${reasonRes.error}`);
        }
      }

      if (errors.length === errorStart && id !== undefined && textRes.text) {
        result.push({
          id,
          text: textRes.text,
          status,
          ...(reason ? { reason } : {}),
        });
      }
    }
  }

  if (errors.length > 0) {
    return {
      valid: false,
      error: formatValidationError(errors),
      errors,
    };
  }

  return { valid: true, items: result };
}

export class TodoStateManager {
  private items: TodoItem[] = [];
  private stateVersion = 0;
  private stateHash = computeStateHash([]);
  private baselineBranchIndex = -1;
  private baselineBranchHash: string | undefined = undefined;
  private readonly appendEntryFn?: (type: string, data: TodoStateSnapshot) => void;

  constructor(appendEntryFn?: (type: string, data: TodoStateSnapshot) => void) {
    this.appendEntryFn = appendEntryFn;
  }

  public getItems(): TodoItem[] {
    return cloneItems(this.items);
  }

  public getStateVersion(): number {
    return this.stateVersion;
  }

  public getStateHash(): string {
    return this.stateHash;
  }

  private validateWritePrecondition(options?: TodoWriteOptions): TodoMutationResult | undefined {
    if (!options) {
      return undefined;
    }
    if (options.expectedVersion !== undefined) {
      if (
        typeof options.expectedVersion !== "number" ||
        !Number.isInteger(options.expectedVersion) ||
        options.expectedVersion < 0
      ) {
        return failure(["expectedVersion must be a non-negative integer"]);
      }
      if (options.expectedVersion !== this.stateVersion) {
        return failure([
          `Stale write rejected: expected version ${options.expectedVersion}, current version is ${this.stateVersion}`,
        ]);
      }
    }
    if (options.expectedHash !== undefined) {
      if (typeof options.expectedHash !== "string" || options.expectedHash.trim().length === 0) {
        return failure(["expectedHash must be a non-empty string"]);
      }
      if (options.expectedHash !== this.stateHash) {
        return failure([
          `Stale write rejected: expected hash '${options.expectedHash}', current hash is '${this.stateHash}'`,
        ]);
      }
    }
    return undefined;
  }

  private getLatestBranchSnapshotInfo(branch: unknown[]): { index: number; hash?: string } {
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i] as { type?: string; customType?: string; data?: unknown };
      if (entry && entry.type === "custom" && entry.customType === "pi-todo-state") {
        const data = entry.data as { hash?: unknown; items?: unknown } | undefined;
        if (data && typeof data === "object") {
          if (typeof data.hash === "string") {
            return { index: i, hash: data.hash };
          }
          if (Array.isArray(data.items)) {
            return { index: i, hash: computeStateHash(data.items as TodoItem[]) };
          }
        }
        return { index: i, hash: "__invalid__" };
      }
    }
    return { index: -1 };
  }

  public checkBranchFreshness(branch: unknown[]): { fresh: boolean; error?: string } {
    if (!Array.isArray(branch)) {
      return { fresh: true };
    }
    const latest = this.getLatestBranchSnapshotInfo(branch);
    if (latest.index === -1) {
      if (this.baselineBranchIndex >= 0) {
        return {
          fresh: false,
          error: "Stale state: todo branch was reset concurrently; reload with 'list' and retry",
        };
      }
      return { fresh: true };
    }
    if (latest.index === this.baselineBranchIndex && latest.hash === this.baselineBranchHash) {
      return { fresh: true };
    }
    if (latest.hash === this.stateHash) {
      this.baselineBranchIndex = latest.index;
      this.baselineBranchHash = latest.hash;
      return { fresh: true };
    }
    return {
      fresh: false,
      error: "Stale state: todo list was modified concurrently on this branch; reload with 'list' and retry",
    };
  }

  private commitState(candidate: TodoItem[]): TodoMutationResult {
    if (areTodoItemsEqual(this.items, candidate)) {
      return { success: true };
    }

    const nextVersion = this.stateVersion + 1;
    const nextHash = computeStateHash(candidate);
    const snapshot: TodoStateSnapshot = {
      version: 1,
      items: cloneItems(candidate),
      stateVersion: nextVersion,
      hash: nextHash,
    };

    if (this.appendEntryFn) {
      try {
        this.appendEntryFn("pi-todo-state", snapshot);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return failure([`Persistence error: ${message}`]);
      }
    }

    this.items = candidate;
    this.stateVersion = nextVersion;
    this.stateHash = nextHash;
    return { success: true };
  }

  public set(rawItems: TodoSetItemInput[], options?: TodoWriteOptions): TodoMutationResult {
    const preconditionError = this.validateWritePrecondition(options);
    if (preconditionError) {
      return preconditionError;
    }

    if (!Array.isArray(rawItems)) {
      return failure(["Items must be an array"]);
    }
    if (rawItems.length > MAX_ITEMS) {
      return failure([`Cannot set more than ${MAX_ITEMS} items`]);
    }

    if (rawItems.length === 0) {
      return this.clear();
    }

    const candidate: TodoItem[] = [];
    const errors: string[] = [];

    for (let i = 0; i < rawItems.length; i++) {
      const raw = rawItems[i];
      const label = `Item ${i + 1}`;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        errors.push(`Item at index ${i} is malformed`);
        continue;
      }

      const errorStart = errors.length;
      const textRes = validateItemText(raw.text);
      const text = textRes.text;
      if (!textRes.valid || !text) {
        errors.push(`${label}: ${textRes.error || "text is invalid"}`);
      }

      const status = raw.status === undefined ? "pending" : raw.status;
      if (!isValidStatus(status)) {
        errors.push(`${label} has invalid status '${String(status)}'`);
        continue;
      }

      let reason: string | undefined;
      if (raw.reason !== undefined) {
        const reasonRes = normalizeReason(status, raw.reason);
        if (!reasonRes.valid) {
          errors.push(`${label}: ${reasonRes.error || "Invalid reason"}`);
        } else {
          reason = reasonRes.reason;
        }
      } else if (status === "blocked") {
        errors.push(`${label}: Blocked status requires a reason`);
      }

      if (errors.length === errorStart && text) {
        candidate.push({
          id: i + 1,
          text,
          status,
          ...(reason ? { reason } : {}),
        });
      }
    }

    if (errors.length > 0) {
      return failure(errors);
    }

    return this.commitState(candidate);
  }

  public update(updates: TodoUpdateItemInput[], options?: TodoWriteOptions): TodoMutationResult {
    const preconditionError = this.validateWritePrecondition(options);
    if (preconditionError) {
      return preconditionError;
    }

    if (!Array.isArray(updates) || updates.length === 0) {
      return failure(["Updates array cannot be empty"]);
    }

    const candidate = cloneItems(this.items);
    const errors: string[] = [];
    const seenIds = new Set<number>();

    for (let i = 0; i < updates.length; i++) {
      const u = updates[i];
      if (!u || typeof u !== "object" || Array.isArray(u) || typeof u.id !== "number" || !Number.isInteger(u.id) || u.id <= 0) {
        errors.push(`Update at index ${i} must include a positive integer id`);
        continue;
      }
      if (seenIds.has(u.id)) {
        errors.push(`Duplicate update for task id ${u.id}`);
        continue;
      }
      seenIds.add(u.id);

      const idx = candidate.findIndex((item) => item.id === u.id);
      if (idx === -1) {
        errors.push(`Unknown task id ${u.id}`);
        continue;
      }

      const current = candidate[idx];
      const updateErrors: string[] = [];

      let newText = current.text;
      if (u.text !== undefined) {
        const textRes = validateItemText(u.text);
        if (!textRes.valid || !textRes.text) {
          updateErrors.push(textRes.error || "text is invalid");
        } else {
          newText = textRes.text;
        }
      }

      const newStatus = u.status !== undefined ? u.status : current.status;
      let newReason: string | undefined;
      if (!isValidStatus(newStatus)) {
        updateErrors.push(`Invalid status '${String(newStatus)}'`);
      } else if (u.reason !== undefined) {
        const reasonRes = normalizeReason(newStatus, u.reason);
        if (!reasonRes.valid) {
          updateErrors.push(reasonRes.error || "Invalid reason");
        } else {
          newReason = reasonRes.reason;
        }
      } else if (newStatus === "blocked") {
        if (current.status === "blocked" && current.reason) {
          newReason = current.reason;
        } else {
          updateErrors.push("Cannot mark blocked without a reason");
        }
      }

      if (updateErrors.length > 0) {
        errors.push(...updateErrors.map((msg) => `Task ${u.id}: ${msg}`));
        continue;
      }

      candidate[idx] = {
        id: current.id,
        text: newText,
        status: newStatus,
        ...(newReason ? { reason: newReason } : {}),
      };
    }

    if (errors.length > 0) {
      return failure(errors);
    }

    return this.commitState(candidate);
  }

  public clear(options?: TodoWriteOptions): TodoMutationResult {
    const preconditionError = this.validateWritePrecondition(options);
    if (preconditionError) {
      return preconditionError;
    }
    return this.commitState([]);
  }

  public restoreFromBranch(branch: unknown[], notifyWarning?: (msg: string) => void): boolean {
    if (!Array.isArray(branch) || branch.length === 0) {
      this.items = [];
      this.stateVersion = 0;
      this.stateHash = computeStateHash([]);
      this.baselineBranchIndex = -1;
      this.baselineBranchHash = undefined;
      return true;
    }

    let latestEntry: { data?: unknown } | null = null;
    let latestIndex = -1;
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i] as { type?: string; customType?: string; data?: unknown };
      if (entry && entry.type === "custom" && entry.customType === "pi-todo-state") {
        latestEntry = entry;
        latestIndex = i;
        break;
      }
    }

    if (!latestEntry) {
      this.items = [];
      this.stateVersion = 0;
      this.stateHash = computeStateHash([]);
      this.baselineBranchIndex = -1;
      this.baselineBranchHash = undefined;
      return true;
    }

    const data = latestEntry.data as {
      version?: unknown;
      items?: unknown;
      stateVersion?: unknown;
      hash?: unknown;
    };
    if (!data || typeof data !== "object" || data.version !== 1 || !Array.isArray(data.items)) {
      this.items = [];
      this.stateVersion = 0;
      this.stateHash = computeStateHash([]);
      this.baselineBranchIndex = latestIndex;
      this.baselineBranchHash = "__invalid__";
      notifyWarning?.("Invalid todo state snapshot found in session; resetting state to empty.");
      return false;
    }

    const validation = validateSnapshotItems(data.items);
    if (!validation.valid || !validation.items) {
      this.items = [];
      this.stateVersion = 0;
      this.stateHash = computeStateHash([]);
      this.baselineBranchIndex = latestIndex;
      this.baselineBranchHash = typeof data.hash === "string" ? data.hash : computeStateHash(data.items as TodoItem[]);
      notifyWarning?.(`Invalid todo snapshot: ${validation.error}; resetting state to empty.`);
      return false;
    }

    this.items = validation.items;
    this.stateHash = computeStateHash(validation.items);
    this.baselineBranchIndex = latestIndex;
    this.baselineBranchHash = typeof data.hash === "string" ? data.hash : this.stateHash;
    this.stateVersion =
      typeof data.stateVersion === "number" && Number.isInteger(data.stateVersion) && data.stateVersion >= 0
        ? data.stateVersion
        : 1;
    return true;
  }
}
