// ---------------------------------------------------------------------------
// What changed since a phone last asked, a page at a time (SRV-7).
//
// A round covers the rows changed after `since` (looking back two minutes more,
// so a save that was still finishing isn't missed) and up to `upTo`, fixed when
// the round starts, in order of time then id. `after` is the last row of the
// page before, its time kept exactly as the database gave it, as text: after
// migration 0014 every row has one time to the microsecond, and a rounded one
// would send the first page for ever.
// ---------------------------------------------------------------------------

import type { SupabaseClient } from "@supabase/supabase-js";
import type { KanjiCard, Vocab } from "../types.ts";
import { isReviewId } from "../review-command.ts";
import { selectAll } from "../supabase/select-all.ts";
import { MAX_ROWS, type SyncResponse } from "./protocol.ts";

const LOOKBACK_MS = 120_000;
const IDS_PER_READ = 100;

type Position = { at: string; id: string };
type Cursor = { since: string | null; upTo: string | null; after: Position | null };
/** No cursor yet: the first download. */
const FIRST: Cursor = { since: null, upTo: null, after: null };
// Everything, as a later round: the phone already holds rows, so it needs the
// deleted words and the cards turned off too.
const AGAIN: Cursor = { since: "1970-01-01T00:00:00.000Z", upTo: null, after: null };

// The times go into a filter, so only what a timestamp is written with.
const isTime = (value: unknown): value is string =>
  typeof value === "string" && /^[\d:.+TZ -]+$/.test(value) && !Number.isNaN(Date.parse(value));

/** The phone's cursor. One that can't be read starts over, which only repeats rows. */
function readCursor(cursor: string | null): Cursor {
  if (cursor === null) return FIRST;
  try {
    const { since, upTo, after } = JSON.parse(cursor);
    const readable =
      (since === null || isTime(since)) &&
      (upTo === null || isTime(upTo)) &&
      (after === null || (isTime(after.at) && isReviewId(after.id)));
    return readable ? { since, upTo, after } : AGAIN;
  } catch {
    return AGAIN;
  }
}

/** A database time in microseconds: a Date alone would drop the last three digits. */
function micros(time: string): number {
  const fraction = time.match(/\.(\d+)/)?.[1] ?? "";
  return Date.parse(time.replace(/\.\d+/, "")) * 1000 + Number(fraction.padEnd(6, "0").slice(0, 6));
}

type Row = Record<string, unknown>;

export async function changesSince(
  supabase: SupabaseClient,
  userId: string,
  cursor: string | null,
  alwaysInclude: string[]
): Promise<
  Pick<SyncResponse, "words" | "cards" | "completeWordIds" | "deletedWordIds" | "cursor" | "more">
> {
  const { since, upTo: fixed, after } = readCursor(cursor);
  const upTo = fixed ?? new Date().toISOString();

  /** The next rows of one table, one more than a page to see whether there are more. */
  async function changed(table: string, column: string, key: string, onlyActive = false) {
    let query = supabase.from(table).select("*").eq("user_id", userId).lte(column, upTo);
    if (onlyActive) query = query.eq("active", true);
    if (after) {
      query = query.or(
        `${column}.gt."${after.at}",and(${column}.eq."${after.at}",${key}.gt.${after.id})`
      );
    } else if (since) {
      query = query.gt(column, new Date(Date.parse(since) - LOOKBACK_MS).toISOString());
    }
    const { data, error } = await query.order(column).order(key).limit(MAX_ROWS + 1);
    if (error) throw new Error(error.message);
    return (data as Row[]).map((row) => ({
      table,
      row,
      at: row[column] as string,
      id: row[key] as string,
    }));
  }

  // The first download has nothing to take away: no cards turned off, no deletions.
  const first = since === null;
  const found = (
    await Promise.all([
      changed("vocab", "changed_at", "id"),
      changed("kanji_cards", "changed_at", "id", first),
      first ? [] : changed("deleted_words", "deleted_at", "word_id"),
    ])
  )
    .flat()
    .sort((a, b) => micros(a.at) - micros(b.at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const page = found.slice(0, MAX_ROWS);
  const more = found.length > page.length;
  const last = page.at(-1);
  const next: Cursor = more
    ? { since, upTo, after: { at: last!.at, id: last!.id } }
    : { since: upTo, upTo: null, after: null };

  // The words named, with all their cards. A few at a time and page by page:
  // the database stops at 1,000 rows without saying so, and the phone would
  // remove every card that was cut off.
  async function named<T extends { id: string }>(table: string, column: string): Promise<T[]> {
    const reads: Promise<T[]>[] = [];
    for (let i = 0; i < alwaysInclude.length; i += IDS_PER_READ) {
      const ids = alwaysInclude.slice(i, i + IDS_PER_READ);
      reads.push(
        selectAll<T>((from, to) =>
          supabase
            .from(table)
            .select("*", { count: "exact" })
            .eq("user_id", userId)
            .in(column, ids)
            .order("id")
            .range(from, to)
        )
      );
    }
    return (await Promise.all(reads)).flat();
  }
  const [words, cards] = await Promise.all([
    named<Vocab>("vocab", "id"),
    named<KanjiCard>("kanji_cards", "vocab_id"),
  ]);

  const rowsOf = <T>(table: string) =>
    page.filter((entry) => entry.table === table).map((entry) => entry.row as T);
  /** Each row once; the later read of the two wins. */
  const unique = <T extends { id: string }>(rows: T[]) => [
    ...new Map(rows.map((row) => [row.id, row])).values(),
  ];

  return {
    words: unique([...rowsOf<Vocab>("vocab"), ...words]),
    cards: unique([...rowsOf<KanjiCard>("kanji_cards"), ...cards]),
    completeWordIds: words.map((word) => word.id),
    deletedWordIds: rowsOf<{ word_id: string }>("deleted_words").map((row) => row.word_id),
    cursor: JSON.stringify(next),
    more,
  };
}
