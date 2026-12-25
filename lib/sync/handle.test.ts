import { test } from "node:test";
import assert from "node:assert/strict";
import { handleSync, type SyncDeps } from "./handle.ts";
import type { SyncResponse } from "./protocol.ts";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const sentAt = "2026-12-20T10:05:00.000Z";
const t = "2026-12-20T10:00:00.000Z";

const grade = {
  id: uuid(1),
  at: t,
  wordId: uuid(101),
  kind: "grade",
  deck: "vocab",
  kanji: null,
  grade: "right",
};
const body = {
  userId: "u1",
  appVersion: "1.0.0",
  sentAt,
  cursor: null as string | null,
  changes: [grade] as unknown[],
  recheck: [] as string[],
};

type Applied = Parameters<SyncDeps["apply"]>[0];
const applied: Applied[] = [];
const pulled: Parameters<SyncDeps["pull"]>[] = [];
const done: SyncDeps["apply"] = async (input) => {
  applied.push(input);
  return {
    results: input.changes.map(({ id }) => ({ id, status: "done" as const })),
    merged: {},
    recheck: [],
    touched: [...new Set([...input.changes.map((c) => c.wordId), ...input.recheck])],
  };
};
/** Like the real one: every word named that the account has is complete. */
const pull: SyncDeps["pull"] = async (...args) => {
  pulled.push(args);
  return {
    words: [],
    cards: [],
    completeWordIds: args[2],
    deletedWordIds: [],
    cursor: "next",
    more: false,
  };
};
const deps: SyncDeps = {
  userId: "u1",
  now: () => Date.parse(sentAt),
  isLimited: async () => false,
  apply: done,
  pull,
};

const answer = async (request: unknown, given: SyncDeps = deps) => {
  const { status, json } = await handleSync(request, given);
  return { status, json: json as SyncResponse };
};

test("too old, somebody else's changes, unreadable, too often: none of them saves anything", async () => {
  applied.length = 0;
  assert.equal((await handleSync({ ...body, appVersion: "0.9.0" }, deps)).status, 426);
  assert.equal((await handleSync({ ...body, userId: "u2" }, deps)).status, 403);
  assert.equal((await handleSync({ changes: "x" }, deps)).status, 400);
  assert.equal((await handleSync(body, { ...deps, isLimited: async () => true })).status, 429);
  assert.equal(applied.length, 0);
});

test("a 426 names the oldest version, even for a request this server can't read", async () => {
  assert.deepEqual(await handleSync({ appVersion: "0.9.0" }, deps), {
    status: 426,
    json: { oldestVersion: "1.0.0" },
  });
  assert.equal((await handleSync({ ...body, appVersion: "1.10.0" }, deps)).status, 200);
});

test("a 400 says why", async () => {
  assert.deepEqual(await handleSync(null, deps), {
    status: 400,
    json: { error: "The request is not an object." },
  });
});

test("the limit can't be checked, or takes over 2 seconds: syncing goes on", async (context) => {
  const logged = context.mock.method(console, "error", () => {});
  assert.equal((await handleSync(body, { ...deps, isLimited: async () => { throw new Error("down"); } })).status, 200);
  assert.equal((await handleSync(body, { ...deps, isLimited: () => new Promise(() => {}) })).status, 200);
  assert.equal(logged.mock.callCount(), 2);
});

test("the answer puts the parts together", async () => {
  applied.length = 0;
  pulled.length = 0;
  const { status, json } = await answer({ ...body, cursor: "here" });
  assert.equal(status, 200);
  assert.deepEqual(json, {
    results: [{ id: uuid(1), status: "done" }],
    merged: {},
    words: [],
    cards: [],
    deletedWordIds: [],
    completeWordIds: [uuid(101)],
    recheck: [],
    cursor: "next",
    more: false,
    oldestVersion: "1.0.0",
  });
  assert.deepEqual(pulled, [["u1", "here", [uuid(101)]]]);
  assert.deepEqual(
    [applied[0].userId, applied[0].deadline, applied[0].blockedWordIds],
    ["u1", deps.now() + 40_000, []]
  );
});

test("nothing reaches applyChanges that didn't go through parseSyncRequest", async () => {
  applied.length = 0;
  const fields = {
    kanji: "  ",
    romaji: null,
    english: null,
    tips: null,
    sentence: null,
    category: null,
    study_as_kanji: false,
    kanji_selection: null,
  };
  const blank = { id: uuid(2), at: t, wordId: uuid(102), kind: "addWord", fields };
  const padded = { ...blank, id: uuid(3), wordId: uuid(103), fields: { ...fields, kanji: " 犬 ", extra: 1 } };
  const { json } = await answer({ ...body, changes: [blank, padded], recheck: ["not an id", uuid(104)] });
  assert.deepEqual(
    applied[0].changes.map((c) => [c.id, c.kind === "addWord" && c.fields]),
    [[uuid(3), { ...fields, kanji: "犬" }]]
  );
  assert.deepEqual(applied[0].blockedWordIds, [uuid(102)]);
  assert.deepEqual(applied[0].recheck, [uuid(104)]);
  assert.deepEqual(json.results, [
    { id: uuid(2), status: "refused", reason: "Kanji cannot be empty." },
    { id: uuid(3), status: "done" },
  ]);
});

test("the word of a change refused at the door still comes back as the account has it", async () => {
  pulled.length = 0;
  const badEdit = {
    id: uuid(4),
    at: t,
    wordId: uuid(105),
    kind: "editWord",
    fields: { kanji: { from: "犬", to: " " } },
  };
  const noWord = { id: uuid(5), at: t, wordId: "nonsense", kind: "deleteWord" };
  await handleSync({ ...body, changes: [grade, badEdit, noWord] }, deps);
  assert.deepEqual(pulled[0][2], [uuid(101), uuid(105)]);
});

test("times are put on the server's clock before they are applied", async () => {
  applied.length = 0;
  // The phone is a day ahead.
  await handleSync(
    { ...body, sentAt: "2026-12-21T10:05:00.000Z", changes: [{ ...grade, at: "2026-12-21T10:00:00.000Z" }] },
    deps
  );
  assert.equal(applied[0].changes[0].at, t);
});

/** Sends again with what the answer says to ask for, as long as it says there is more. */
async function syncUntilDone(recheck: string[], given: SyncDeps) {
  let request = { ...body, changes: [] as unknown[], recheck };
  let requests = 0;
  const complete: string[] = [];
  let more = true;
  while (more && requests < 10) {
    const { json } = await answer(request, given);
    requests++;
    complete.push(...json.completeWordIds);
    more = json.more;
    request = { ...request, recheck: json.recheck, cursor: json.cursor };
  }
  return { requests, complete };
}

const many = Array.from({ length: 450 }, (_, i) => uuid(1000 + i));
const none: SyncDeps["apply"] = async (input) => ({ ...(await done(input)), recheck: input.recheck });

test("450 words under recheck: three requests, and each word is listed as complete once", async () => {
  const { requests, complete } = await syncUntilDone(many, deps);
  assert.deepEqual([requests, new Set(complete).size, complete.length], [3, 450, 450]);
});

test("if none can be rebuilt: one request, then stop", async () => {
  applied.length = 0;
  const allFailed = await answer({ ...body, changes: [], recheck: many }, { ...deps, apply: none });
  assert.deepEqual([allFailed.json.more, allFailed.json.recheck.length], [false, 450]);
  assert.equal(applied[0].recheck.length, 200);
  // The rest go ahead of the ones that failed, so the next request reaches them.
  assert.deepEqual(allFailed.json.recheck, [...many.slice(200), ...many.slice(0, 200)]);
  assert.deepEqual(allFailed.json.completeWordIds, []);
});

test("a word still waiting under recheck isn't listed as complete, even if a change names it", async () => {
  const last = many[449];
  const { json } = await answer({ ...body, changes: [{ ...grade, wordId: last }], recheck: many });
  assert.ok(!json.completeWordIds.includes(last));
  assert.equal(json.more, true);
});

test("more rows to fetch means more, even when nothing can be rebuilt", async () => {
  const further: SyncDeps["pull"] = async (...args) => ({ ...(await pull(...args)), more: true });
  const { json } = await answer({ ...body, changes: [], recheck: many }, { ...deps, apply: none, pull: further });
  assert.equal(json.more, true);
});
