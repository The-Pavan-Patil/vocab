import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_CHANGES,
  MAX_ROWS,
  OLDEST_APP_VERSION,
  cleanText,
  correctTimes,
  parseSyncRequest as parse,
  type ChangeResult,
  type SyncChange,
} from "./protocol.ts";

// The PRD's assertions read `request`, `refused` and `fields` straight off the
// answer. This view of the real function lets them be written word for word.
type Answer = {
  ok: boolean;
  request: { changes: { fields: Record<string, unknown> }[] };
  refused: ChangeResult[];
  blockedWordIds: string[];
};
const parseSyncRequest = parse as unknown as (body: unknown) => Answer;

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const t = "2026-12-23T10:00:00.000Z";
const sentAt = "2026-12-23T10:05:00.000Z";
const now = Date.parse(sentAt);

const gradeAt = (at: string): SyncChange => ({
  id: uuid(1),
  at,
  wordId: uuid(101),
  kind: "grade",
  deck: "vocab",
  kanji: null,
  grade: "right",
});
const good = gradeAt(t);
const add = {
  id: uuid(2),
  at: t,
  wordId: uuid(102),
  kind: "addWord",
  fields: {
    kanji: "食べる",
    romaji: "taberu",
    english: "to eat",
    tips: "a tip",
    sentence: null,
    category: "verb",
    study_as_kanji: true,
    kanji_selection: ["食"],
  },
} satisfies SyncChange;
const edit = {
  id: uuid(3),
  at: t,
  wordId: uuid(103),
  kind: "editWord",
  fields: {
    english: { from: "to eat", to: "to have a meal" },
    study_as_kanji: { from: false, to: true },
    kanji_selection: { from: null, to: ["食"] },
  },
} satisfies SyncChange;
const remove: SyncChange = { id: uuid(4), at: t, wordId: uuid(104), kind: "deleteWord" };
const smartGrade: SyncChange = { ...good, id: uuid(5), kind: "grade", deck: "all-kanji", kanji: "𠮟", grade: "wrong" };

const request = {
  userId: uuid(900),
  appVersion: "1.0.0",
  sentAt,
  cursor: null,
  changes: [] as unknown[],
  recheck: [] as string[],
};
const tooMany = {
  ...request,
  changes: Array.from({ length: MAX_CHANGES + 1 }, (_, i) => ({ ...good, id: uuid(i) })),
};

test("the limits", () => {
  assert.deepEqual([OLDEST_APP_VERSION, MAX_CHANGES, MAX_ROWS], ["1.0.0", 200, 500]);
});

test("a good request of every kind comes through as it was", () => {
  const body = { ...request, cursor: "abc", changes: [good, add, edit, remove, smartGrade], recheck: [uuid(105)] };
  assert.deepEqual(parse(body), { ok: true, request: body, refused: [], blockedWordIds: [] });
});

test("one bad change is refused by itself, and the good ones go on", () => {
  const parsed = parseSyncRequest({ ...request, changes: [good, { ...good, id: "b", kind: "fly" }] });
  assert.deepEqual([parsed.request.changes.length, parsed.refused.map((r) => [r.id, r.status])], [1, [["b", "refused"]]]);
});

test("a refused add blocks its word", () => {
  assert.deepEqual(parseSyncRequest({ ...request, changes: [{ ...add, fields: { ...add.fields, kanji: " " } }] }).blockedWordIds, [add.wordId]);
});

test("a refused edit blocks nothing", () => {
  const parsed = parseSyncRequest({ ...request, changes: [{ ...edit, fields: { kanji: { from: "犬", to: " " } } }] });
  assert.deepEqual([parsed.refused.length, parsed.blockedWordIds], [1, []]);
});

test("text is cleaned as the website does it, the old value of an edit too", () => {
  assert.equal(parseSyncRequest({ ...request, changes: [{ ...add, fields: { ...add.fields, tips: " " } }] }).request.changes[0].fields.tips, null);
  assert.deepEqual(parseSyncRequest({ ...request, changes: [{ ...edit, fields: { tips: { from: "", to: " x " } } }] }).request.changes[0].fields.tips, { from: null, to: "x" });
  assert.deepEqual(["a\u0000b", "𠮟る", "犬　", " \u0000 "].map(cleanText), ["ab", "𠮟る", "犬", null]);
});

test("half of a two-part character is taken out, and what isn't text is nothing", () => {
  assert.deepEqual(["a\uD842b", "\uDF9F犬", 5, null, undefined].map(cleanText), ["ab", "犬", null, null, null]);
});

test("a field of the wrong type is refused", () => {
  assert.equal(parseSyncRequest({ ...request, changes: [{ ...add, fields: { ...add.fields, kanji_selection: "食" } }] }).refused.length, 1);
});

test("so is every other value the database would fail on", () => {
  const bad: unknown[] = [
    { ...good, id: "not-a-uuid" },
    { ...good, wordId: "w1" },
    { ...good, at: "yesterday" },
    { ...good, kind: "fly" },
    { ...good, grade: "easy" },
    { ...good, deck: "other" },
    { ...good, kanji: 5 },
    { ...smartGrade, kanji: null },
    { ...smartGrade, kanji: "食べ" },
    { ...add, fields: null },
    { ...add, fields: { ...add.fields, romaji: 5 } },
    { ...add, fields: { ...add.fields, sentence: undefined } },
    { ...add, fields: { ...add.fields, study_as_kanji: "yes" } },
    { ...add, fields: { ...add.fields, kanji_selection: ["食べ"] } },
    { ...add, fields: { ...add.fields, kanji_selection: [1] } },
    { ...edit, fields: [] },
    { ...edit, fields: { tips: "x" } },
    { ...edit, fields: { tips: { from: null, to: 1 } } },
    { ...edit, fields: { study_as_kanji: { from: null, to: true } } },
    { ...edit, fields: { kanji_selection: { from: "食", to: null } } },
    { ...edit, fields: { kanji_selection: { from: [1], to: null } } },
    { ...edit, fields: { kanji_selection: { to: null } } },
    { ...edit, fields: { kanji_selection: { from: null, to: ["食べ"] } } },
  ];
  for (const change of bad) {
    const parsed = parseSyncRequest({ ...request, changes: [change] });
    assert.deepEqual(
      [parsed.ok, parsed.request.changes, parsed.refused.map((r) => r.status)],
      [true, [], ["refused"]],
      JSON.stringify(change)
    );
  }
});

test("the old kanji choices of an edit stay exactly as the account holds them", () => {
  // Rows saved before choices were checked. The database compares this with what it holds.
  const from = ["食べ", " 食", "", "食", "食"];
  const parsed = parseSyncRequest({ ...request, changes: [{ ...edit, fields: { kanji_selection: { from, to: ["食"] } } }] });
  assert.deepEqual([parsed.refused, parsed.request.changes[0]?.fields.kanji_selection], [[], { from, to: ["食"] }]);
});

// The other texts are cleaned. The old choices are compared as they are, so a broken one is refused:
// the database can't read it, and the phone would send the change for ever.
test("a broken character in the old kanji choices of an edit is refused by itself", () => {
  for (const from of [["\ud800"], ["食", "橋\udc00"], ["食\u0000"]]) {
    const bad = { ...edit, fields: { kanji_selection: { from, to: ["橋"] } } };
    const parsed = parseSyncRequest({ ...request, changes: [bad, good] });
    assert.deepEqual(parsed.refused, [
      { id: bad.id, status: "refused", reason: "The old kanji choices have a broken character." },
    ]);
    assert.deepEqual(parsed.request.changes, [good]);
  }
});

test("a whole two-part character in the old kanji choices is not broken", () => {
  const fields = { kanji_selection: { from: ["𠮟"], to: ["橋"] } };
  const parsed = parseSyncRequest({ ...request, changes: [{ ...edit, fields }] });
  assert.deepEqual([parsed.refused, parsed.request.changes[0]?.fields], [[], fields]);
});

test("only what the protocol names is passed on", () => {
  const parsed = parse({
    ...request,
    extra: 1,
    changes: [{ ...edit, extra: 1, fields: { ease: { from: 1, to: 9 }, tips: { from: null, to: "x" } } }],
  });
  assert.deepEqual(parsed, {
    ok: true,
    request: { ...request, changes: [{ ...edit, fields: { tips: { from: null, to: "x" } } }] },
    refused: [],
    blockedWordIds: [],
  });
});

test("a time outside 1970 to 9999 is refused", () => {
  for (const at of ["-271821-04-20T00:00:00Z", "0000-01-01T00:00:00Z", "1969-12-31T23:59:59.999Z", "+010000-01-01T00:00:00Z"]) {
    const parsed = parseSyncRequest({ ...request, changes: [{ ...good, at }] });
    assert.deepEqual([parsed.request.changes, parsed.refused.map((r) => r.reason)], [[], ["The change has no valid time."]], at);
    assert.equal(parseSyncRequest({ ...request, sentAt: at }).ok, false, at);
  }
  for (const at of ["1970-01-01T00:00:00.000Z", "9999-12-31T23:59:59.999Z"]) {
    assert.equal(parseSyncRequest({ ...request, changes: [{ ...good, at }] }).request.changes.length, 1, at);
    assert.equal(parseSyncRequest({ ...request, sentAt: at }).ok, true, at);
  }
});

test("one impossible time doesn't stop the others being corrected", () => {
  const fiveMinutesAhead = "2026-12-23T10:10:00.000Z";
  const parsed = parse({ ...request, sentAt: fiveMinutesAhead, changes: [{ ...good, at: "-271821-04-20T00:00:00Z" }, good] });
  assert.ok(parsed.ok);
  assert.equal(correctTimes(parsed.request.changes, parsed.request.sentAt, now).length, 1);
});

test("a phone whose clock says January 1970 still gets sensible dates", () => {
  const parsed = parse({ ...request, sentAt: "1970-01-02T00:05:00Z", changes: [{ ...good, at: "1970-01-02T00:00:00Z" }] });
  assert.ok(parsed.ok);
  const [corrected] = correctTimes(parsed.request.changes, parsed.request.sentAt, Date.parse("2026-12-23T10:05:00Z"));
  assert.equal(corrected.at, "2026-12-23T10:00:00.000Z");
});

test("a request that can't be read at all", () => {
  for (const bad of [{ ...request, userId: undefined }, { ...request, changes: "x" }, { ...request, changes: [{ kind: "grade" }] }, tooMany]) assert.equal(parseSyncRequest(bad).ok, false);
  for (const bad of [
    null,
    "x",
    { ...request, appVersion: 1 },
    { ...request, sentAt: "noon" },
    { ...request, cursor: 5 },
    { ...request, recheck: "x" },
    { ...request, changes: [null] },
  ]) assert.equal(parseSyncRequest(bad).ok, false, JSON.stringify(bad));
  assert.equal(parseSyncRequest({ ...tooMany, changes: tooMany.changes.slice(1) }).ok, true);
});

test("a word to check again that can't be a word id is left out", () => {
  const parsed = parse({ ...request, recheck: [uuid(105), "x", 3] });
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.request.recheck, [uuid(105)]);
});

test("a phone a day behind has every time moved forward a day", () => {
  assert.equal(correctTimes([gradeAt("2026-12-22T10:00:00Z")], "2026-12-22T10:05:00Z", Date.parse("2026-12-23T10:05:00Z"))[0].at, "2026-12-23T10:00:00.000Z");
});

test("a phone ahead of the server has its times moved back", () => {
  assert.equal(correctTimes([gradeAt("2026-12-24T10:00:00Z")], "2026-12-24T10:05:00Z", now)[0].at, t);
});

test("under a minute apart is network delay, not a wrong clock", () => {
  assert.equal(correctTimes([gradeAt(t)], sentAt, Date.parse(sentAt) + 40_000)[0].at, t);
});

for (const [side, lead] of [["ahead", 630_000], ["behind", -630_000]] as const) {
  test(`a change sent again by a phone 10½ minutes ${side} gets the same time`, () => {
    const left = Date.parse("2026-12-23T10:05:00Z"); // our clock as the request first leaves
    const phone = (ms: number) => new Date(ms + lead).toISOString();
    const change = gradeAt(phone(left - 3_000));
    const send = (later: number, delay: number) => {
      const arrived = left + later + delay;
      const [corrected] = correctTimes([change], phone(left + later), arrived);
      assert.ok(Date.parse(corrected.at) <= arrived);
      return corrected.at;
    };
    assert.equal(send(5_000, 900), send(0, 200));
  });
}

test("no time is ever in the future", () => {
  assert.ok(Date.parse(correctTimes([gradeAt("2027-01-01T00:00:00Z")], sentAt, now)[0].at) <= now);
});

// Damaged data only: a phone clock at the far end of what is read would date a change before the
// year 0, which Postgres refuses, so the person would see it as one that couldn't be saved.
test("no corrected time is before 1970", () => {
  const [corrected] = correctTimes([gradeAt("2026-12-23T10:00:00Z")], "9999-12-31T23:59:59.999Z", now);
  assert.equal(corrected.at, "1970-01-01T00:00:00.000Z");
});
