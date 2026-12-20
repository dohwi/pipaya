import { K, read, write } from "../persist";
import type { Draft } from "../store-model";

export type NextChoice = { choice: Draft; requestId: string; destination?: string };
export type PendingChoices = Record<string, NextChoice>;

export function readChoices(fallback: PendingChoices = {}): PendingChoices {
  return read<PendingChoices>(K.nextConnections, fallback) ?? {};
}

/** Merge one change with current storage. A late handoff must not clear a newer selection. */
export function updateChoice(current: PendingChoices, key: string, value: NextChoice | undefined, expected?: string): PendingChoices {
  const latest = readChoices(current);
  if (expected !== undefined && latest[key]?.requestId !== expected) return latest;
  const next = { ...latest };
  if (value) next[key] = value;
  else if (Object.hasOwn(next, key)) delete next[key];
  else return latest;
  write(K.nextConnections, next);
  return next;
}
