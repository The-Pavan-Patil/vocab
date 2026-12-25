// ---------------------------------------------------------------------------
// The sync call without Next.js, so Node can test it: check the request, save
// the changes, then answer with what changed.
// ---------------------------------------------------------------------------

import type { applyChanges } from "./apply.ts";
import type { changesSince } from "./pull.ts";
import { within } from "./kanji-info.ts";
import { isReviewId } from "../review-command.ts";
import {
  OLDEST_APP_VERSION,
  correctTimes,
  parseSyncRequest,
  type ChangeResult,
  type SyncResponse,
} from "./protocol.ts";

/** The route's limit is 60 seconds; no new change is started after this. */
const APPLY_MS = 40_000;
const LIMIT_WAIT_MS = 2_000;
// The list under recheck can hold a whole import, and Vercel refuses answers
// over 4.5 MB: one request rebuilds this many.
const RECHECK_PER_REQUEST = 200;

export type SyncDeps = {
  userId: string;
  now(): number;
  isLimited(): Promise<boolean>;
  /** applyChanges and changesSince, with `supabase` already filled in. */
  apply(input: Parameters<typeof applyChanges>[1]): ReturnType<typeof applyChanges>;
  pull(userId: string, cursor: string | null, alwaysInclude: string[]): ReturnType<typeof changesSince>;
};

function isTooOld(version: string): boolean {
  const oldest = OLDEST_APP_VERSION.split(".").map(Number);
  const given = version.split(".").map(Number);
  for (const [i, part] of oldest.entries()) {
    const difference = (given[i] || 0) - part;
    if (difference !== 0) return difference < 0;
  }
  return false;
}

/** The words of changes that parseSyncRequest refused: apply never sees them. */
function wordsOf(body: unknown, refused: ChangeResult[]): string[] {
  const ids = new Set(refused.map((result) => result.id));
  return (body as { changes: { id: string; wordId?: unknown }[] }).changes
    .filter((change) => ids.has(change.id))
    .map((change) => change.wordId)
    .filter(isReviewId);
}

export async function handleSync(
  body: unknown,
  deps: SyncDeps
): Promise<{ status: number; json: unknown }> {
  const answer = (status: number, json: unknown) => ({ status, json });
  const started = deps.now();

  let limited = false;
  try {
    limited = await within(LIMIT_WAIT_MS, deps.isLimited());
  } catch (error) {
    // Vercel can't be asked, as under `next start`: syncing goes on.
    console.error("sync: the limit wasn't checked", (error as Error).message);
  }
  if (limited) return answer(429, { error: "Too many requests." });

  // Before the request is read: an old app may send what this server can't.
  const version = (body as { appVersion?: unknown } | null)?.appVersion;
  if (typeof version === "string" && isTooOld(version)) {
    return answer(426, { oldestVersion: OLDEST_APP_VERSION });
  }
  const parsed = parseSyncRequest(body);
  if (!parsed.ok) return answer(400, { error: parsed.error });
  const { request, refused, blockedWordIds } = parsed;
  if (request.userId !== deps.userId) {
    return answer(403, { error: "These changes belong to another account." });
  }

  const now = request.recheck.slice(0, RECHECK_PER_REQUEST);
  const rest = request.recheck.slice(RECHECK_PER_REQUEST);
  const applied = await deps.apply({
    userId: deps.userId,
    changes: correctTimes(request.changes, request.sentAt, deps.now()),
    recheck: now,
    blockedWordIds,
    deadline: started + APPLY_MS,
  });
  // Every word named comes back, so a refused edit can be undone on the phone.
  const named = [...new Set([...applied.touched, ...wordsOf(body, refused)])];
  const page = await deps.pull(deps.userId, request.cursor, named);

  // The rest go ahead of the ones that failed, so the next request reaches them.
  const recheck = [...new Set([...rest, ...applied.recheck])];
  const waiting = new Set(recheck);
  const failed = new Set(applied.recheck);
  // Asking again at once is no use if none of these could be rebuilt.
  const further = rest.length > 0 && !now.every((id) => failed.has(id));

  const json: SyncResponse = {
    results: [...refused, ...applied.results],
    merged: applied.merged,
    words: page.words,
    cards: page.cards,
    deletedWordIds: page.deletedWordIds,
    completeWordIds: page.completeWordIds.filter((id) => !waiting.has(id)),
    recheck,
    cursor: page.cursor,
    more: page.more || further,
    oldestVersion: OLDEST_APP_VERSION,
  };
  return answer(200, json);
}
