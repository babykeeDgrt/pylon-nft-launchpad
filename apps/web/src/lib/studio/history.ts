export const DEFAULT_MAX_HISTORY = 50;

export interface UndoRedoStack<T> {
  past: T[];
  future: T[];
  maxSteps: number;
}

function normalizeMaxSteps(maxSteps?: number): number {
  if (typeof maxSteps !== "number" || !Number.isFinite(maxSteps)) {
    return DEFAULT_MAX_HISTORY;
  }
  return Math.max(1, Math.floor(maxSteps));
}

export function createHistoryStack<T>(
  maxSteps: number = DEFAULT_MAX_HISTORY,
): UndoRedoStack<T> {
  return {
    past: [],
    future: [],
    maxSteps: normalizeMaxSteps(maxSteps),
  };
}

export function pushHistory<T>(
  stack: UndoRedoStack<T>,
  snapshot: T,
  maxSteps?: number,
): UndoRedoStack<T> {
  const limit = normalizeMaxSteps(maxSteps ?? stack.maxSteps);
  const nextPast = [...stack.past, snapshot];
  const trimmedPast =
    nextPast.length > limit ? nextPast.slice(nextPast.length - limit) : nextPast;
  return {
    past: trimmedPast,
    future: [],
    maxSteps: limit,
  };
}

export function undoHistory<T>(
  stack: UndoRedoStack<T>,
  current: T,
): { stack: UndoRedoStack<T>; value: T | null } {
  if (stack.past.length === 0) {
    return { stack, value: null };
  }
  const previous = stack.past[stack.past.length - 1]!;
  const nextPast = stack.past.slice(0, -1);
  const nextFuture = [current, ...stack.future];
  const trimmedFuture =
    nextFuture.length > stack.maxSteps
      ? nextFuture.slice(0, stack.maxSteps)
      : nextFuture;
  return {
    stack: {
      past: nextPast,
      future: trimmedFuture,
      maxSteps: stack.maxSteps,
    },
    value: previous,
  };
}

export function redoHistory<T>(
  stack: UndoRedoStack<T>,
  current: T,
): { stack: UndoRedoStack<T>; value: T | null } {
  if (stack.future.length === 0) {
    return { stack, value: null };
  }
  const next = stack.future[0]!;
  const nextFuture = stack.future.slice(1);
  const nextPast = [...stack.past, current];
  const trimmedPast =
    nextPast.length > stack.maxSteps
      ? nextPast.slice(nextPast.length - stack.maxSteps)
      : nextPast;
  return {
    stack: {
      past: trimmedPast,
      future: nextFuture,
      maxSteps: stack.maxSteps,
    },
    value: next,
  };
}

export function canUndo<T>(stack: UndoRedoStack<T>): boolean {
  return stack.past.length > 0;
}

export function canRedo<T>(stack: UndoRedoStack<T>): boolean {
  return stack.future.length > 0;
}

/** Per-trait undo/redo stack registry keyed by `variantId`. */
export class TraitHistoryMap<T> {
  private readonly stacks = new Map<string, UndoRedoStack<T>>();
  private readonly maxSteps: number;

  constructor(maxSteps: number = DEFAULT_MAX_HISTORY) {
    this.maxSteps = normalizeMaxSteps(maxSteps);
  }

  getStack(variantId: string): UndoRedoStack<T> {
    let stack = this.stacks.get(variantId);
    if (!stack) {
      stack = createHistoryStack<T>(this.maxSteps);
      this.stacks.set(variantId, stack);
    }
    return stack;
  }

  push(variantId: string, snapshot: T): UndoRedoStack<T> {
    const next = pushHistory(this.getStack(variantId), snapshot, this.maxSteps);
    this.stacks.set(variantId, next);
    return next;
  }

  undo(variantId: string, current: T): { stack: UndoRedoStack<T>; value: T | null } {
    const result = undoHistory(this.getStack(variantId), current);
    this.stacks.set(variantId, result.stack);
    return result;
  }

  redo(variantId: string, current: T): { stack: UndoRedoStack<T>; value: T | null } {
    const result = redoHistory(this.getStack(variantId), current);
    this.stacks.set(variantId, result.stack);
    return result;
  }

  canUndo(variantId: string): boolean {
    const stack = this.stacks.get(variantId);
    return stack ? canUndo(stack) : false;
  }

  canRedo(variantId: string): boolean {
    const stack = this.stacks.get(variantId);
    return stack ? canRedo(stack) : false;
  }

  delete(variantId: string): boolean {
    return this.stacks.delete(variantId);
  }

  clear(): void {
    this.stacks.clear();
  }
}
