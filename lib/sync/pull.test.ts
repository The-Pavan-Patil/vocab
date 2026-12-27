import { test } from "node:test";
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import { changesSince } from "./pull.ts";

type Row = Record<string, unknown>;

/** A time as Postgres compares it: to the microsecond. */
const exact = (time: string) => {
  const [, seconds, fraction = ""] = time.match(/^(.{19})(?:\.(\d+))?(?:Z|\+00:00)$/)!;
  return `${seconds}.${fraction.padEnd(6, "0")}`;
};
const TIMES = ["changed_at", "deleted_at"];
const value = (row: Row, column: string) =>
  TIMES.includes(column) ? exact(row[column] as string) : (row[column] as string);
const bound = (column: string, given: string) => (TIMES.includes(column) ? exact(given) : given);

/** A Supabase of rows in memory that, like the real one, never answers with more than 1,000. */
function fakeDb(tables: { vocab?: Row[]; kanji_cards?: Row[]; deleted_words?: Row[] }) {
  const all: Record<string, Row[]> = { vocab: [], kanji_cards: [], deleted_words: [], ...tables };
  function from(table: string) {
    const filters: ((row: Row) => boolean)[] = [];
    const sorts: string[] = [];
    let slice: [number, number] = [0, 1000];
    const run = () => {
      const found = all[table]
        .filter((row) => filters.every((f) => f(row)))
        .sort((a, b) => {
          for (const column of sorts) {
            const [x, y] = [value(a, column), value(b, column)];
            if (x !== y) return x < y ? -1 : 1;
          }
          return 0;
        });
      const [start, size] = slice;
      return {
        data: found.slice(start, start + Math.min(size, 1000)).map((row) => ({ ...row })),
        error: null,
        count: found.length,
      };
    };
    const where = (f: (row: Row) => boolean) => {
      filters.push(f);
      return query;
    };
    const query = {
      select: () => query,
      eq: (column: string, given: unknown) => where((row) => row[column] === given),
      in: (column: string, given: unknown[]) => where((row) => given.includes(row[column])),
      gt: (column: string, given: string) => where((row) => value(row, column) > bound(column, given)),
      lte: (column: string, given: string) => where((row) => value(row, column) <= bound(column, given)),
      // Only the shape a page uses: time.gt."T",and(time.eq."T",id.gt.I)
      or(filter: string) {
        const match = filter.match(/^(\w+)\.gt\."([^"]+)",and\(\1\.eq\."\2",(\w+)\.gt\.([\w-]+)\)$/);
        assert.ok(match, filter);
        const [, time, after, key, id] = match;
        return where((row) => {
          const own = value(row, time);
          return own > exact(after) || (own === exact(after) && (row[key] as string) > id);
        });
      },
      order(column: string) {
        sorts.push(column);
        return query;
      },
      limit(size: number) {
        slice = [0, size];
        return query;
      },
      range(first: number, last: number) {
        slice = [first, last - first + 1];
        return query;
      },
      then(resolve: (result: unknown) => unknown, reject?: (reason: unknown) => unknown) {
        return Promise.resolve().then(run).then(resolve, reject);
      },
    };
    return query;
  }
  return { supabase: { from } as unknown as SupabaseClient, tables: all };
}

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const migrated = "2026-12-01T09:30:00.123456+00:00";
const word = (n: number, changed_at = migrated): Row => ({ id: uuid(n), user_id: "u1", changed_at });
const card = (n: number, wordN: number, extra: Row = {}): Row => ({
  id: uuid(n),
  user_id: "u1",
  vocab_id: uuid(wordN),
  active: true,
  changed_at: migrated,
  ...extra,
});
const gone = (n: number, deleted_at = migrated): Row => ({ word_id: uuid(n), user_id: "u1", deleted_at });
/** Now, or `minutes` from now, as the database writes a time. */
const time = (minutes = 0) => new Date(Date.now() + minutes * 60_000).toISOString().replace("Z", "+00:00");
const ids = (rows: { id: string }[]) => rows.map((row) => row.id);

type Page = Awaited<ReturnType<typeof changesSince>>;
/** Every page of one round. */
async function round(supabase: SupabaseClient, cursor: string | null) {
  const pages: Page[] = [];
  do {
    pages.push(await changesSince(supabase, "u1", cursor, []));
    cursor = pages.at(-1)!.cursor;
  } while (pages.at(-1)!.more && pages.length < 10);
  return { pages, cursor };
}
/** The cursor a phone holds after a round that ended at `upTo`. */
async function syncedAt(upTo: string) {
  const { cursor } = await changesSince(fakeDb({}).supabase, "u1", null, []);
  return JSON.stringify({ ...JSON.parse(cursor), since: upTo });
}

test("1,200 rows that share one time, to the microsecond: three pages, each row once", async () => {
  const { supabase } = fakeDb({
    vocab: Array.from({ length: 700 }, (_, i) => word(i)),
    kanji_cards: Array.from({ length: 500 }, (_, i) => card(10_000 + i, i)),
  });
  const { pages } = await round(supabase, null);
  assert.deepEqual(pages.map((p) => p.more), [true, true, false]);
  assert.deepEqual(pages.map((p) => p.words.length + p.cards.length), [500, 500, 200]);
  assert.equal(new Set(pages.flatMap((p) => ids([...p.words, ...p.cards]))).size, 1200);
});

test("a row that changes between pages comes in the next round, not never", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-20T10:00:00Z") });
  const { supabase, tables } = fakeDb({ vocab: Array.from({ length: 600 }, (_, i) => word(i)) });
  const first = await changesSince(supabase, "u1", null, []);
  t.mock.timers.tick(1000);
  const changedMidway = uuid(3);
  tables.vocab[3].changed_at = time();
  const second = await changesSince(supabase, "u1", first.cursor, []);
  assert.equal(second.more, false);
  assert.ok(!second.words.some((w) => w.id === changedMidway));
  t.mock.timers.tick(1000);
  const nextRound = await changesSince(supabase, "u1", second.cursor, []);
  assert.ok(nextRound.words.some((w) => w.id === changedMidway));
});

test("the first download has only active cards and no deleted words", async () => {
  const { supabase } = fakeDb({
    vocab: [word(1)],
    kanji_cards: [card(2, 1), card(3, 1, { active: false })],
    deleted_words: [gone(4)],
  });
  const first = await changesSince(supabase, "u1", null, []);
  assert.deepEqual(first.deletedWordIds, []);
  assert.deepEqual(ids(first.cards), [uuid(2)]);
});

test("a later round has the cards turned off and the words deleted since", async () => {
  const { supabase } = fakeDb({
    kanji_cards: [card(3, 1, { active: false, changed_at: time(-1) })],
    deleted_words: [gone(4, time(-1)), gone(5, time(-60))],
  });
  const page = await changesSince(supabase, "u1", await syncedAt(time(-5)), []);
  assert.deepEqual(ids(page.cards), [uuid(3)]);
  assert.deepEqual(page.deletedWordIds, [uuid(4)]);
});

test("changed since looks back two minutes further than asked", async () => {
  const since = time(-10);
  const { supabase } = fakeDb({ vocab: [word(1, time(-11)), word(2, time(-13))] });
  const page = await changesSince(supabase, "u1", await syncedAt(since), []);
  assert.deepEqual(ids(page.words), [uuid(1)]);
});

test("rows that differ only in their microseconds keep the database's order", async () => {
  const at = (micros: string) => `2026-12-01T09:30:00.123${micros}+00:00`;
  const { supabase } = fakeDb({
    vocab: [...Array.from({ length: 499 }, (_, i) => word(100 + i, "2026-12-01T09:00:00+00:00")), word(9, at("001"))],
    // Later than word 9 within the same millisecond, with an id that sorts before it.
    kanji_cards: [card(1, 100, { changed_at: at("999") })],
  });
  const { pages } = await round(supabase, null);
  assert.equal(pages.flatMap((p) => [...p.words, ...p.cards]).length, 501);
});

test("another account's rows never come", async () => {
  const { supabase } = fakeDb({ vocab: [{ ...word(1), user_id: "u2" }] });
  const page = await changesSince(supabase, "u1", null, [uuid(1)]);
  assert.deepEqual([page.words, page.completeWordIds], [[], []]);
});

test("a replaced or refused edit still brings back the word as the account has it", async () => {
  const replacedWordId = uuid(1);
  const { supabase } = fakeDb({ vocab: [word(1)] });
  const page = await changesSince(supabase, "u1", await syncedAt(time(-5)), [replacedWordId]);
  assert.ok(page.words.some((w) => w.id === replacedWordId));
});

test("every word named in the request comes back with all its cards, even if nothing changed", async () => {
  const gradedWordId = uuid(1);
  const { supabase } = fakeDb({ vocab: [word(1)], kanji_cards: [card(2, 1), card(3, 1, { active: false })] });
  const page = await changesSince(supabase, "u1", await syncedAt(time(-5)), [gradedWordId]);
  assert.deepEqual(
    [page.cards.filter((c) => c.vocab_id === gradedWordId).length, page.completeWordIds],
    [2, [gradedWordId]]
  );
});

test("a word that changed and is named too comes once", async () => {
  const { supabase } = fakeDb({ vocab: [word(1)], kanji_cards: [card(2, 1)] });
  const page = await changesSince(supabase, "u1", null, [uuid(1)]);
  assert.deepEqual([ids(page.words), ids(page.cards)], [[uuid(1)], [uuid(2)]]);
});

test("a word that only changed on the website comes without its cards, and isn't listed as complete", async () => {
  const websiteWordId = uuid(1);
  const { supabase } = fakeDb({
    vocab: [word(1, time(-1))],
    kanji_cards: [card(2, 1, { changed_at: time(-60) })],
  });
  const page = await changesSince(supabase, "u1", await syncedAt(time(-5)), []);
  assert.deepEqual([page.words.map((w) => w.id), page.cards, page.completeWordIds], [[websiteWordId], [], []]);
});

test('a word whose "add" was put off isn\'t in the account, so it isn\'t listed either', async () => {
  const { supabase } = fakeDb({ vocab: [word(1)] });
  const putOff = await changesSince(supabase, "u1", await syncedAt(time(-5)), [uuid(9)]);
  assert.deepEqual(putOff.completeWordIds, []);
});

test("the words named come on top of the 500, and none of their cards is cut off", async () => {
  const named = Array.from({ length: 150 }, (_, i) => uuid(i));
  const { supabase } = fakeDb({
    vocab: [
      ...Array.from({ length: 150 }, (_, i) => word(i, time(-60))),
      ...Array.from({ length: 500 }, (_, i) => word(1000 + i, time(-1))),
    ],
    // 100 words of 11 cards each is more than one answer holds.
    kanji_cards: Array.from({ length: 1650 }, (_, i) => card(5000 + i, Math.floor(i / 11), { changed_at: time(-60) })),
  });
  const page = await changesSince(supabase, "u1", await syncedAt(time(-5)), named);
  assert.deepEqual(
    [page.words.length, page.cards.length, page.completeWordIds.length, page.more],
    [650, 1650, 150, false]
  );
});

test("a cursor that can't be read starts from the beginning", async () => {
  const { supabase } = fakeDb({ vocab: [word(1)] });
  for (const cursor of ["x", "null", '{"since":1}', '{"since":null,"upTo":null,"after":{"at":"),id.gt.","id":"x"}}']) {
    const page = await changesSince(supabase, "u1", cursor, []);
    assert.deepEqual(ids(page.words), [uuid(1)], cursor);
  }
});

test("after a cursor that can't be read, earlier deletions and cards turned off still come", async () => {
  const { supabase } = fakeDb({
    vocab: [word(1)],
    kanji_cards: [card(2, 1, { active: false })],
    deleted_words: [gone(4)],
  });
  for (const cursor of ["x", '{"since":1}']) {
    const page = await changesSince(supabase, "u1", cursor, []);
    assert.deepEqual([ids(page.cards), page.deletedWordIds], [[uuid(2)], [uuid(4)]], cursor);
  }
});

test("a read that fails is an error", async () => {
  const query: Record<string, unknown> = {
    then: (resolve: (result: unknown) => unknown) => resolve({ data: null, error: { message: "down" } }),
  };
  for (const name of ["select", "eq", "gt", "lte", "or", "order", "limit", "in", "range"]) query[name] = () => query;
  const supabase = { from: () => query } as unknown as SupabaseClient;
  await assert.rejects(changesSince(supabase, "u1", null, []), /down/);
});
