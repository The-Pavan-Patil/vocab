import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import type { SupabaseClient } from "@supabase/supabase-js";
import { applyChanges } from "./apply.ts";
import { parseSyncRequest, type SyncChange, type WordField } from "./protocol.ts";

// ---------------------------------------------------------------------------
// kanjiapi.dev: every character is an N5 kanji, unless a test takes it down or
// says it is no kanji.
// ---------------------------------------------------------------------------

const down = new Set<string>();
const unknown = new Set<string>();
globalThis.fetch = async (input: string | URL | Request) => {
  const [, path, encoded] = String(input).match(/\/v1\/(kanji|words)\/(.+)$/)!;
  const character = decodeURIComponent(encoded);
  if (down.has(character)) return new Response("", { status: 500 });
  if (unknown.has(character)) return new Response("", { status: 404 });
  return Response.json(path === "kanji" ? { kanji: character, jlpt: 5 } : []);
};
beforeEach(() => {
  down.clear();
  unknown.clear();
});

// ---------------------------------------------------------------------------
// A Supabase that keeps its rows in memory. The four database functions behave
// as 0014_sync.sql and 0012 do, as far as these tests need.
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;
type DbError = { code: string; message: string };
type Reply = { data?: unknown; error?: DbError | null };

const TEXT_FIELDS = ["romaji", "english", "tips", "sentence"] as const;
const ALREADY_USED = { code: "22023", message: "client review id was already used for another review" };

function fakeDb(words: Row[] = []) {
  const tables: Record<string, Row[]> = { vocab: [], kanji_cards: [], kanji: [], reviews: [] };
  const order: string[] = [];
  const rpcs: { name: string; args: Row }[] = [];
  const deleted: string[] = [];
  const added: Record<string, Row> = {};
  /** Errors to give back, by rpc name or "table.action"; a list is used up one by one. */
  const fail: Record<string, DbError | DbError[]> = {};
  let serial = 0;
  const hooks: { onRpc?: () => void; onCardWrite?: () => void } = {};

  const word = (row: Row): Row => ({
    user_id: "u1",
    created_at: "2026-01-01T00:00:00.000Z",
    field_edits: {},
    romaji: null,
    english: null,
    tips: null,
    sentence: null,
    category: null,
    study_as_kanji: false,
    kanji_selection: null,
    last_reviewed_at: null,
    ...row,
  });
  tables.vocab.push(...words.map(word));

  const faultFor = (key: string): DbError | null => {
    const fault = fail[key];
    if (Array.isArray(fault)) return fault.shift() ?? null;
    return fault ?? null;
  };

  function from(table: string) {
    const filters: ((row: Row) => boolean)[] = [];
    let action = "select";
    let payload: Row | Row[] = {};
    let options: { ignoreDuplicates?: boolean } = {};
    const run = (): { data: Row[]; error: DbError | null; count: number } => {
      const error = faultFor(`${table}.${action}`);
      if (error) return { data: [], error, count: 0 };
      const found = tables[table].filter((row) => filters.every((f) => f(row)));
      if (action === "delete") {
        tables[table] = tables[table].filter((row) => !found.includes(row));
      } else if (action === "update") {
        for (const row of found) Object.assign(row, payload);
      } else if (action === "upsert") {
        if (table === "kanji_cards") hooks.onCardWrite?.();
        const keys = table === "kanji" ? ["character"] : ["user_id", "vocab_id", "character"];
        // syncKanjiCards writes lists of cards; a single inactive card is written alone.
        if (table === "kanji_cards" && Array.isArray(payload)) order.push("syncKanjiCards");
        for (const row of [payload].flat()) {
          const same = tables[table].find((r) => keys.every((key) => r[key] === row[key]));
          if (same) {
            if (!options.ignoreDuplicates) Object.assign(same, row);
            continue;
          }
          const fresh = { id: `card${++serial}`, last_reviewed_at: null, all_last_reviewed_at: null, ...row };
          tables[table].push(fresh);
          added[table] = fresh;
        }
      }
      const data = found.map((row) => ({ ...row }));
      return { data, error: null, count: data.length };
    };
    const query = {
      select: () => query,
      order: () => query,
      range: () => query,
      eq(column: string, value: unknown) {
        if (action === "delete" && column === "id") deleted.push(value as string);
        filters.push((row) => row[column] === value);
        return query;
      },
      in(column: string, values: unknown[]) {
        filters.push((row) => values.includes(row[column]));
        return query;
      },
      delete() {
        action = "delete";
        return query;
      },
      update(value: Row) {
        action = "update";
        payload = value;
        return query;
      },
      upsert(value: Row | Row[], given: { ignoreDuplicates?: boolean } = {}) {
        action = "upsert";
        payload = value;
        options = given;
        return query;
      },
      async maybeSingle() {
        const { data, error } = run();
        return { data: data[0] ?? null, error };
      },
      then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) {
        return Promise.resolve().then(run).then(resolve, reject);
      },
    };
    return query;
  }

  const byId = (id: unknown) => tables.vocab.find((row) => row.id === id);
  const newer = (row: Row, field: string, at: string) =>
    Date.parse(((row.field_edits as Row)[field] ?? row.created_at) as string) < Date.parse(at);

  const functions: Record<string, (args: Row) => Reply> = {
    sync_add_word({ p_id, p_at, p_fields }) {
      const fields = p_fields as Row;
      if (byId(p_id)) return { data: { status: "done", wordId: p_id, replaced: [] } };
      const same = tables.vocab.find((row) => row.kanji === fields.kanji);
      if (same) {
        const replaced: string[] = [];
        for (const f of TEXT_FIELDS) {
          if (fields[f] === same[f]) continue;
          if (!same[f] || (same.field_edits as Row)[f] === p_at) same[f] = fields[f];
          else if (fields[f] !== null) replaced.push(f);
        }
        return { data: { status: "done", wordId: same.id, replaced } };
      }
      tables.vocab.push(word({ ...fields, id: p_id, created_at: p_at }));
      return { data: { status: "done", wordId: p_id, replaced: [] } };
    },
    sync_edit_word({ p_id, p_at, p_changes }) {
      const row = byId(p_id);
      if (!row) return { data: { status: "gone" } };
      const apply: Row = {};
      const replaced: string[] = [];
      for (const [f, { from, to }] of Object.entries(p_changes as Record<string, { from: unknown; to: unknown }>)) {
        const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
        if (same(row[f], to)) continue;
        if (same(row[f], from) || newer(row, f, p_at as string)) apply[f] = to;
        else replaced.push(f);
      }
      if (apply.kanji && tables.vocab.some((w) => w.kanji === apply.kanji && w.id !== p_id)) {
        return { data: { status: "refused", reason: "duplicate" } };
      }
      Object.assign(row, apply);
      for (const f of Object.keys(apply)) (row.field_edits as Row)[f] = p_at;
      return { data: { status: "done", replaced } };
    },
    commit_vocab_review(args) {
      const at = args.p_mode === "kanji" ? "kanji_last_reviewed_at" : "last_reviewed_at";
      return commit(args, "vocab", "vocab_id", args.p_vocab_id, args.p_mode, at);
    },
    commit_kanji_card_review(args) {
      const all = args.p_deck === "all";
      const at = all ? "all_last_reviewed_at" : "last_reviewed_at";
      return commit(args, "kanji_cards", "kanji_card_id", args.p_card_id, all ? "kanji_all" : "kanji_char", at);
    },
  };

  function commit(args: Row, table: string, key: string, id: unknown, mode: unknown, column: string): Reply {
    const card = tables[table].find((row) => row.id === id);
    const prior = tables.reviews.find((r) => r.client_review_id === args.p_client_review_id);
    if (prior) {
      if (prior[key] !== id || prior.mode !== mode || prior.grade !== args.p_grade) return { error: ALREADY_USED };
      return { data: card ?? null };
    }
    if (!card) return { data: null };
    if ((card[column] ?? null) !== args.p_expected_last_reviewed_at) {
      return { error: { code: "PT409", message: "This card was reviewed elsewhere. Refresh and try again." } };
    }
    if (args.p_apply_schedule) card[column] = args.p_last_reviewed_at;
    tables.reviews.push({ client_review_id: args.p_client_review_id, [key]: id, mode, grade: args.p_grade });
    return { data: { ...card } };
  }

  function rpc(name: string, args: Row) {
    const answer = async () => {
      rpcs.push({ name, args });
      order.push(name);
      hooks.onRpc?.();
      const error = faultFor(name);
      if (error) return { data: null, error };
      return { data: null, error: null, ...functions[name](args) };
    };
    return {
      maybeSingle: answer,
      then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) {
        return answer().then(resolve, reject);
      },
    };
  }

  return {
    supabase: { from, rpc } as unknown as SupabaseClient,
    tables,
    order,
    deleted,
    fail,
    hooks,
    addWord: (row: Row) => tables.vocab.push(word(row)),
    inserted: (table: string) => added[table],
    calls: (name: string) => rpcs.filter((call) => call.name === name).length,
    rpc: (name: string) =>
      rpcs.findLast((call) => call.name === name)!.args as Row & { p_fields: { kanji: string } },
    card: (wordId: string, character: string) =>
      tables.kanji_cards.find((c) => c.vocab_id === wordId && c.character === character)!,
    apply(changes: SyncChange[], extra: Partial<Parameters<typeof applyChanges>[1]> = {}) {
      return applyChanges(this.supabase, {
        userId: "u1",
        changes,
        recheck: [],
        blockedWordIds: [],
        deadline: Date.now() + 40_000,
        ...extra,
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Changes
// ---------------------------------------------------------------------------

const phoneId = "phoneId";
const accountId = "accountId";
const wordId = "wordId";
const otherWordId = "otherWordId";

let serial = 0;
/** Minutes after 10:00 on 20 December 2026. */
const at = (minute: number) => new Date(Date.UTC(2026, 11, 20, 10, minute)).toISOString();
const base = (id: string, minute: number) => ({ id: `change${++serial}`, at: at(minute), wordId: id });

type Fields = Extract<SyncChange, { kind: "addWord" }>["fields"];
const add = (id: string, fields: Partial<Fields> = {}, minute = 0): SyncChange => ({
  ...base(id, minute),
  kind: "addWord",
  fields: {
    kanji: "犬",
    romaji: null,
    english: null,
    tips: null,
    sentence: null,
    category: null,
    study_as_kanji: false,
    kanji_selection: null,
    ...fields,
  },
});
const edit = (id: string, fields: Partial<Record<WordField, [unknown, unknown]>>, minute = 1): SyncChange =>
  ({
    ...base(id, minute),
    kind: "editWord",
    fields: Object.fromEntries(Object.entries(fields).map(([f, [from, to]]) => [f, { from, to }])),
  }) as SyncChange;
const remove = (id: string, minute = 2): SyncChange => ({ ...base(id, minute), kind: "deleteWord" });
const gradeOn = (id: string, minute = 3): SyncChange => ({
  ...base(id, minute),
  kind: "grade",
  deck: "vocab",
  kanji: null,
  grade: "right",
});
const kanjiGrade = (id: string, character = "食", minute = 3): SyncChange => ({
  ...base(id, minute),
  kind: "grade",
  deck: "smart-kanji",
  kanji: character,
  grade: "right",
});
const eating = { kanji: "食べる", study_as_kanji: true, kanji_selection: ["食"] };
const statuses = (out: Awaited<ReturnType<typeof applyChanges>>) => out.results.map((r) => r.status);

// ---------------------------------------------------------------------------

test("a grade is planned from the card and saved with its own time and id", async () => {
  const db = fakeDb([{ id: wordId, kanji: "犬" }]);
  const change = gradeOn(wordId);
  const out = await db.apply([change]);
  assert.deepEqual(out.results, [{ id: change.id, status: "done" }]);
  const args = db.rpc("commit_vocab_review");
  assert.deepEqual(
    [args.p_vocab_id, args.p_mode, args.p_reviewed_at, args.p_client_review_id, args.p_apply_schedule, args.p_reps],
    [wordId, "word", change.at, change.id, true, 1]
  );
  assert.equal(args.p_last_reviewed_at, change.at);
  assert.deepEqual(out.touched, [wordId]);
});

test("the phone's word was merged: later changes in the same request follow it", async () => {
  const db = fakeDb([{ id: accountId, kanji: "犬" }]);
  const out = await db.apply([add(phoneId), gradeOn(phoneId)]);
  assert.deepEqual(out.merged, { phoneId: accountId });
  assert.equal(db.rpc("commit_vocab_review").p_vocab_id, accountId);
  assert.deepEqual(out.touched, [accountId]);
});

test("a kanji grade right after its word was added: cards are rebuilt first, then found by word and kanji", async () => {
  const db = fakeDb();
  const out = await db.apply([add(wordId, eating), kanjiGrade(wordId)]);
  const { order } = db;
  assert.deepEqual(order, ["sync_add_word", "syncKanjiCards", "commit_kanji_card_review"]);
  assert.deepEqual(statuses(out), ["done", "done"]);
  assert.equal(db.rpc("commit_kanji_card_review").p_card_id, db.card(wordId, "食").id);
  assert.equal("p_deck" in db.rpc("commit_kanji_card_review"), false);
});

test("an All Kanji grade goes to the card's All Kanji schedule", async () => {
  const db = fakeDb();
  await db.apply([add(wordId, eating), { ...kanjiGrade(wordId), deck: "all-kanji" } as SyncChange]);
  assert.equal(db.rpc("commit_kanji_card_review").p_deck, "all");
});

test("cards couldn't be rebuilt: the grade waits, no inactive card is made, the word counts, and the app asks again", async (t) => {
  t.mock.method(console, "error", () => {});
  const db = fakeDb();
  db.fail["kanji_cards.upsert"] = { code: "57014", message: "canceling statement due to statement timeout" };
  const out = await db.apply([add(wordId, eating), kanjiGrade(wordId)]);
  assert.deepEqual(out.results.map((r) => r.status), ["done", "later"]);
  assert.deepEqual(out.recheck, [wordId]);
  assert.deepEqual(db.tables.kanji_cards, []);
  assert.equal(db.tables.vocab.length, 1);
});

test("one refused change doesn't stop the next", async () => {
  const db = fakeDb([
    { id: wordId, kanji: "犬" },
    { id: otherWordId, kanji: "猫" },
  ]);
  const out = await db.apply([edit(wordId, { kanji: ["犬", "猫"] }), gradeOn(wordId)]);
  assert.deepEqual(out.results.map((r) => r.status), ["refused", "done"]);
  assert.equal(out.results[0].reason, "The word is already in your account.");
});

test("a value the database refuses is refused with a reason", async () => {
  const db = fakeDb([{ id: wordId, kanji: "犬" }]);
  db.fail.sync_edit_word = { code: "23514", message: 'violates check constraint "vocab_check"' };
  const out = await db.apply([edit(wordId, { tips: [null, "x"] })]);
  assert.deepEqual(statuses(out), ["refused"]);
  assert.equal(out.results[0].reason, "One of its values can’t be saved.");
});

test("somebody graded the card at the same moment (PT409): read again and retry", async () => {
  const db = fakeDb([{ id: wordId, kanji: "犬" }]);
  db.fail.commit_vocab_review = [{ code: "PT409", message: "reviewed elsewhere" }];
  const out = await db.apply([gradeOn(wordId)]);
  const { calls } = db;
  assert.equal(calls("commit_vocab_review"), 2);
  assert.deepEqual(statuses(out), ["done"]);
});

test("after 3 retries the grade waits", async (t) => {
  t.mock.method(console, "error", () => {});
  const db = fakeDb([{ id: wordId, kanji: "犬" }]);
  db.fail.commit_vocab_review = { code: "PT409", message: "reviewed elsewhere" };
  const out = await db.apply([gradeOn(wordId)]);
  assert.equal(db.calls("commit_vocab_review"), 4);
  assert.deepEqual(statuses(out), ["later"]);
});

test("a database fault puts a change off, and what depends on it waits too", async (t) => {
  t.mock.method(console, "error", () => {});
  const db = fakeDb();
  db.fail.sync_add_word = { code: "57014", message: "canceling statement due to statement timeout" };
  const out = await db.apply([add(wordId), gradeOn(wordId)]);
  assert.deepEqual(out.results.map((r) => r.status), ["later", "later"]);
  assert.equal(db.calls("commit_vocab_review"), 0);
});

test("an edit put off holds the word's later changes, so they stay in order", async (t) => {
  t.mock.method(console, "error", () => {});
  const db = fakeDb([
    { id: wordId, kanji: "犬", tips: "a" },
    { id: otherWordId, kanji: "猫" },
  ]);
  db.fail.sync_edit_word = [{ code: "08006", message: "connection failure" }];
  const out = await db.apply([
    edit(wordId, { tips: ["a", "b"] }),
    edit(wordId, { tips: ["b", "c"] }, 2),
    gradeOn(otherWordId),
  ]);
  assert.deepEqual(statuses(out), ["later", "later", "done"]);
});

test('the same for a word whose "add" couldn\'t be read', async () => {
  const db = fakeDb();
  const applied = (input: { changes: SyncChange[]; blockedWordIds: string[] }) =>
    db.apply(input.changes, { blockedWordIds: input.blockedWordIds });
  assert.equal((await applied({ changes: [gradeOn("w1")], blockedWordIds: ["w1"] })).results[0].status, "later");
});

test('a change to a word whose "add" the database refused is later, not gone', async () => {
  const db = fakeDb();
  db.fail.sync_add_word = { code: "22021", message: "invalid byte sequence" };
  const out = await db.apply([add(wordId), gradeOn(wordId)]);
  assert.deepEqual(statuses(out), ["refused", "later"]);
});

test("added and deleted on the phone: the account's word is never touched", async () => {
  const db = fakeDb([{ id: accountId, kanji: "犬" }]);
  const out = await db.apply([add(phoneId), edit(phoneId, { tips: [null, "x"] }), gradeOn(phoneId), remove(phoneId)]);
  const { calls, deleted } = db;
  assert.deepEqual([calls("sync_add_word"), deleted.includes(accountId)], [0, false]);
  assert.deepEqual(deleted, [phoneId]);
  assert.deepEqual(statuses(out), ["done", "done", "done", "done"]);
  assert.equal(calls("sync_edit_word") + calls("commit_vocab_review"), 0);
});

test("added and renamed: the new name becomes a word of its own", async () => {
  const db = fakeDb([{ id: accountId, kanji: "犬" }]);
  const out = await db.apply([add(phoneId), edit(phoneId, { kanji: ["犬", "猫"] })]);
  const { rpc } = db;
  assert.equal(rpc("sync_add_word").p_fields.kanji, "猫");
  assert.deepEqual(out.merged, {});
  assert.deepEqual(db.tables.vocab.map((w) => w.kanji), ["犬", "猫"]);
  assert.deepEqual(statuses(out), ["done", "done"]);
});

test("added and edited: the account's tip stays, and the change that typed the last tip is told so, once", async () => {
  const db = fakeDb([{ id: accountId, kanji: "犬", tips: "the account's" }]);
  const out = await db.apply([add(phoneId, { tips: "first" }), edit(phoneId, { tips: ["first", "last"] })]);
  assert.deepEqual(out.results.map((r) => r.replaced ?? []), [[], ["tips"]]);
  assert.equal(db.tables.vocab[0].tips, "the account's");
  assert.equal(db.calls("sync_edit_word"), 0);
});

test("two edits of one tip, sent again after a lost answer: the first is not reported as replaced", async () => {
  const db = fakeDb([{ id: wordId, kanji: "犬", tips: "c", field_edits: { tips: at(2) } }]);
  const out = await db.apply([edit(wordId, { tips: ["a", "b"] }, 1), edit(wordId, { tips: ["b", "c"] }, 2)]);
  assert.deepEqual(out.results.map((r) => r.replaced ?? []), [[], []]);
});

test("an edit that loses to a later one elsewhere is reported", async () => {
  const db = fakeDb([{ id: wordId, kanji: "犬", tips: "c", field_edits: { tips: at(9) } }]);
  const out = await db.apply([edit(wordId, { tips: ["a", "b"] })]);
  assert.deepEqual(out.results[0].replaced, ["tips"]);
});

// The website changed the sentence of 犬 and renamed the word to 猫, which the phone then added.
test("a replaced edit is still reported when an added word merges into the edited one", async () => {
  const db = fakeDb([{ id: accountId, kanji: "猫", sentence: "from the website", field_edits: { sentence: at(9) } }]);
  const out = await db.apply([edit(accountId, { sentence: ["first", "typed on the phone"] }, 1), add(phoneId, { kanji: "猫" }, 2)]);
  assert.deepEqual(out.results.map((r) => r.replaced ?? []), [["sentence"], []]);
});

test("what a merged add loses is reported on it, not on an edit of the account's word", async () => {
  const db = fakeDb([{ id: accountId, kanji: "猫", tips: "the account's" }]);
  const out = await db.apply([add(phoneId, { kanji: "猫", tips: "typed with the add" }), edit(accountId, { tips: ["the account's", "typed in the edit"] })]);
  assert.deepEqual(out.results.map((r) => r.replaced ?? []), [["tips"], []]);
  assert.equal(db.tables.vocab[0].tips, "typed in the edit");
});

test("an add tells the database when each folded edit was typed", async () => {
  const db = fakeDb();
  await db.apply([add(phoneId, {}, 0), edit(phoneId, { tips: [null, "one"] }, 1), edit(phoneId, { tips: ["one", "two"], english: [null, "dog"] }, 2)]);
  assert.deepEqual((db.rpc("sync_add_word").p_fields as Row).edit_times, { tips: [at(1), at(2)], english: [at(2)] });
});

test('an "add" sent again after a lost answer, then an edit: the edit still lands, although the word was there', async () => {
  const db = fakeDb([{ id: phoneId, kanji: "犬" }]);
  const out = await db.apply([add(phoneId), edit(phoneId, { tips: [null, "new"] })]);
  const { calls } = db;
  assert.equal(calls("sync_edit_word"), 1);
  assert.equal(db.tables.vocab[0].tips, "new");
  assert.deepEqual(statuses(out), ["done", "done"]);
});

test("a delete is done whether or not the word is there", async () => {
  const db = fakeDb([{ id: wordId, kanji: "犬" }]);
  const out = await db.apply([remove(wordId), remove(otherWordId)]);
  assert.deepEqual(statuses(out), ["done", "done"]);
  assert.deepEqual(db.tables.vocab, []);
});

test("a change to a word that isn't in the account is gone", async () => {
  const db = fakeDb();
  const out = await db.apply([edit(wordId, { tips: [null, "x"] }), gradeOn(wordId), kanjiGrade(otherWordId)]);
  assert.deepEqual(statuses(out), ["gone", "gone", "gone"]);
});

test('kanjiapi.dev answers 500: the kanji grade is "later" and the word is asked for again', async () => {
  down.add("食");
  const db = fakeDb();
  const out = await db.apply([add(wordId, eating), kanjiGrade(wordId)]);
  assert.deepEqual([out.results[1].status, out.recheck], ["later", [wordId]]);
});

test('a 404 is a real answer: "refused", with a reason', async () => {
  unknown.add("食");
  const db = fakeDb();
  const out = await db.apply([add(wordId, eating), kanjiGrade(wordId)]);
  assert.deepEqual([out.results[1].status, out.recheck], ["refused", []]);
  assert.equal(out.results[1].reason, "“食” is not a known kanji.");
});

test("a kanji the word doesn't study, whose look-up fails: the grade waits", async () => {
  down.add("龍");
  const db = fakeDb([{ id: wordId, kanji: "犬" }]);
  const out = await db.apply([kanjiGrade(wordId, "龍")]);
  assert.deepEqual(statuses(out), ["later"]);
  assert.deepEqual(db.tables.kanji_cards, []);
});

test("only another word's kanji fails: that word waits alone", async () => {
  down.add("龍");
  const db = fakeDb();
  const out = await db.apply([
    add(otherWordId, { kanji: "龍", study_as_kanji: true, kanji_selection: ["龍"] }),
    add(wordId, eating),
    kanjiGrade(wordId),
  ]);
  const graded = db.card(wordId, "食");
  assert.deepEqual(
    [out.results.map((r) => r.status), out.recheck, graded.active],
    [["done", "done", "done"], [otherWordId], true]
  );
});

test("added, graded, then kanji study turned off before the first sync: the grade counts, on a card that isn't active", async () => {
  const db = fakeDb();
  const out = await db.apply([
    add(wordId, eating),
    kanjiGrade(wordId),
    edit(wordId, { study_as_kanji: [true, false] }, 4),
  ]);
  const { inserted } = db;
  assert.deepEqual(
    [out.results.map((r) => r.status), inserted("kanji_cards").active],
    [["done", "done", "done"], false]
  );
  assert.equal(db.calls("commit_kanji_card_review"), 1);
});

test("the same when the word was corrected to one without the kanji", async () => {
  const db = fakeDb();
  const out = await db.apply([
    add(wordId, eating),
    kanjiGrade(wordId),
    edit(wordId, { kanji: ["食べる", "たべる"] }, 4),
  ]);
  const { inserted } = db;
  assert.deepEqual(
    [out.results.map((r) => r.status), inserted("kanji_cards").active],
    [["done", "done", "done"], false]
  );
  assert.equal(inserted("kanji_cards").word, "たべる");
});

test('a grade saved on the account\'s word, whose answer was lost, is "done" after a rename', async () => {
  const dog = { kanji: "犬", study_as_kanji: true, kanji_selection: ["犬"] };
  const db = fakeDb([{ id: accountId, ...dog }]);
  const changes = [add(phoneId, dog), kanjiGrade(phoneId, "犬")];
  assert.deepEqual(statuses(await db.apply(changes)), ["done", "done"]);
  // Renamed on the website before the phone sends the same changes again.
  db.tables.vocab[0].kanji = "猫";
  const resent = await db.apply(changes);
  assert.equal(resent.results[1].status, "done");
});

test('out of time: the rest come back as "later"', async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const db = fakeDb([{ id: wordId, kanji: "犬" }]);
  db.hooks.onRpc = () => (now += 41_000);
  const out = await db.apply([gradeOn(wordId), gradeOn(wordId), remove(wordId)]);
  assert.deepEqual(out.results.map((r) => r.status), ["done", "later", "later"]);
});

test("a folded edit of a merged word is done even when time runs out: there is nothing left to do", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const db = fakeDb([{ id: accountId, kanji: "犬", tips: "theirs" }]);
  db.hooks.onRpc = () => (now += 41_000);
  const out = await db.apply([add(phoneId), edit(phoneId, { tips: [null, "mine"] })]);
  assert.deepEqual(statuses(out), ["done", "done"]);
  assert.deepEqual(out.results[1].replaced, ["tips"]);
});

test("a fault between a merged \"add\" and its edit leaves the account's text alone", async (t) => {
  t.mock.method(console, "error", () => {});
  const db = fakeDb([{ id: accountId, kanji: "犬", tips: "the account's tip" }]);
  db.fail.commit_vocab_review = [{ code: "08006", message: "connection failure" }];
  const changes = [add(phoneId, { tips: "first" }), gradeOn(phoneId), edit(phoneId, { tips: ["first", "last"] })];
  const out = await db.apply(changes);
  // What the phone still holds goes again, now for the account's word.
  const held = changes.filter((_, i) => out.results[i].status === "later");
  await db.apply(held.map((change) => ({ ...change, wordId: out.merged.phoneId })));
  assert.equal(db.tables.vocab[0].tips, "the account's tip");
  assert.deepEqual(statuses(out), ["done", "later", "done"]);
  assert.deepEqual(out.results[2].replaced, ["tips"]);
});

test("kanji look-ups stop 20 seconds before the changes do", async (t) => {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const db = fakeDb([{ id: wordId, ...eating }]);
  const late = await db.apply([], { recheck: [wordId], deadline: now + 20_000 });
  assert.deepEqual(late.recheck, [wordId]);
  const inTime = await db.apply([], { recheck: [wordId], deadline: now + 20_001 });
  assert.deepEqual(inTime.recheck, []);
});

test("a card another request made in the meantime is left as it is", async () => {
  const db = fakeDb([{ id: wordId, kanji: "犬" }]);
  // It appears after this request looked for it and before it writes its own.
  db.hooks.onCardWrite = () =>
    db.tables.kanji_cards.push({ id: "theirs", user_id: "u1", vocab_id: wordId, character: "食", active: true });
  const out = await db.apply([kanjiGrade(wordId)]);
  assert.deepEqual(statuses(out), ["done"]);
  assert.deepEqual(db.tables.kanji_cards.map((c) => [c.id, c.active]), [["theirs", true]]);
});

test("another account's words and cards are neither read nor changed", async () => {
  const db = fakeDb([{ id: otherWordId, user_id: "u2", ...eating }]);
  const card = { id: "theirs", user_id: "u2", vocab_id: otherWordId, character: "食", active: true };
  db.tables.kanji_cards.push({ ...card });
  const word = { ...db.tables.vocab[0] };
  const out = await db.apply([gradeOn(otherWordId), kanjiGrade(otherWordId), remove(otherWordId)], {
    recheck: [otherWordId],
  });
  assert.deepEqual(statuses(out), ["gone", "gone", "done"]);
  assert.equal(db.calls("commit_vocab_review") + db.calls("commit_kanji_card_review"), 0);
  assert.deepEqual([db.tables.vocab, db.tables.kanji_cards], [[word], [card]]);
});

test("words under recheck get their cards, changes or not", async () => {
  const db = fakeDb([{ id: wordId, ...eating }]);
  const out = await db.apply([], { recheck: [wordId, otherWordId] });
  assert.equal(db.card(wordId, "食").active, true);
  assert.deepEqual(out.recheck, []);
  assert.deepEqual(out.touched, [wordId, otherWordId]);
});

test("words that can't be read stay under recheck", async (t) => {
  t.mock.method(console, "error", () => {});
  const db = fakeDb([{ id: wordId, ...eating }]);
  db.fail["vocab.select"] = { code: "08006", message: "connection failure" };
  const out = await db.apply([], { recheck: [wordId] });
  assert.deepEqual(out.recheck, [wordId]);
});

// SRV-8: one file of requests per app release, never edited afterwards.
test("every saved request of a released app version still parses and applies", async () => {
  const folder = new URL("./saved-requests/", import.meta.url);
  const files = readdirSync(folder);
  assert.ok(files.includes("1.0.0.json"));
  const kinds = new Set<string>();
  for (const file of files) {
    const db = fakeDb();
    for (const body of JSON.parse(readFileSync(new URL(file, folder), "utf8"))) {
      const parsed = parseSyncRequest(body);
      assert.ok(parsed.ok, file);
      assert.deepEqual(parsed.refused, [], file);
      assert.equal(parsed.request.changes.length, body.changes.length, file);
      assert.deepEqual(parsed.request.recheck, body.recheck, file);
      const { request } = parsed;
      const out = await db.apply(request.changes, { recheck: request.recheck });
      assert.deepEqual(statuses(out), request.changes.map(() => "done"), file);
      assert.deepEqual(out.recheck, [], file);
      for (const change of request.changes) {
        kinds.add(change.kind === "grade" ? `grade ${change.deck}` : change.kind);
      }
    }
  }
  assert.deepEqual(
    [...kinds].sort(),
    ["addWord", "deleteWord", "editWord", "grade all-kanji", "grade smart-kanji", "grade vocab", "grade word-kanji"]
  );
});
