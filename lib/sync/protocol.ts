// ---------------------------------------------------------------------------
// The shapes of the sync call, shared with the phone app, which has an exact
// copy of this file. So: types and lib/review-command.ts only, imported by
// relative path, and nothing that needs Node or Next.js.
//
// The sync call doesn't pass through the website's own input checks, so
// parseSyncRequest does that work. A value the database would refuse must be
// refused here, or the phone would send it again at every sync.
// ---------------------------------------------------------------------------

import type { DeckId } from "../decks.ts";
import { isReviewId } from "../review-command.ts";
import type { Grade } from "../srs.ts";
import type { KanjiCard, Vocab } from "../types.ts";

export const OLDEST_APP_VERSION = "1.0.0";
export const MAX_CHANGES = 200,
  MAX_ROWS = 500;

export type WordField =
  | "kanji"
  | "romaji"
  | "english"
  | "tips"
  | "sentence"
  | "category"
  | "study_as_kanji"
  | "kanji_selection";

export type SyncChange = { id: string; at: string; wordId: string } & (
  | { kind: "addWord"; fields: Pick<Vocab, WordField> }
  | { kind: "editWord"; fields: { [F in WordField]?: { from: Vocab[F]; to: Vocab[F] } } }
  | { kind: "deleteWord" }
  | { kind: "grade"; deck: DeckId; kanji: string | null; grade: Grade }
);

export type SyncRequest = {
  userId: string;
  appVersion: string;
  sentAt: string;
  cursor: string | null;
  changes: SyncChange[];
  recheck: string[];
};

export type ChangeResult = {
  id: string;
  status: "done" | "gone" | "refused" | "later";
  reason?: string;
  replaced?: WordField[];
};

export type SyncResponse = {
  results: ChangeResult[];
  merged: Record<string, string>;
  words: Vocab[];
  cards: KanjiCard[];
  deletedWordIds: string[];
  completeWordIds: string[]; // words whose kanji cards are all in this answer
  recheck: string[];
  cursor: string;
  more: boolean;
  oldestVersion: string;
};

// The null character, and halves of two-part characters: with the u flag a
// whole pair, such as 𠮟, is one character outside this range.
const BROKEN = /[\u0000\uD800-\uDFFF]/u;

/** Trimmed, without characters the database refuses; a blank is null. */
export function cleanText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.replace(new RegExp(BROKEN, "gu"), "").trim() || null;
}

const DECKS: Record<DeckId, "word" | "kanji"> = {
  vocab: "word",
  "word-kanji": "word",
  "smart-kanji": "kanji",
  "all-kanji": "kanji",
};
const GRADES: Grade[] = ["remember", "right", "wrong"];

/** Why one change is refused. */
class Refusal extends Error {}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function oneCharacter(value: unknown): string | null {
  const text = cleanText(value);
  return text !== null && [...text].length === 1 ? text : null;
}

function optionalText(value: unknown, field: WordField): string | null {
  if (value !== null && typeof value !== "string") throw new Refusal(`${field} is not text.`);
  return cleanText(value);
}

/** One reader per word field: the cleaned value, or a Refusal. */
const FIELDS: { [F in WordField]: (value: unknown) => Vocab[F] } = {
  kanji: (value) => {
    const text = cleanText(value);
    if (text === null) throw new Refusal("Kanji cannot be empty.");
    return text;
  },
  romaji: (value) => optionalText(value, "romaji"),
  english: (value) => optionalText(value, "english"),
  tips: (value) => optionalText(value, "tips"),
  sentence: (value) => optionalText(value, "sentence"),
  category: (value) => optionalText(value, "category"),
  study_as_kanji: (value) => {
    if (typeof value !== "boolean") throw new Refusal("study_as_kanji is not true or false.");
    return value;
  },
  kanji_selection: (value) => {
    if (value === null) return null;
    if (Array.isArray(value)) {
      const characters = value.map(oneCharacter);
      if (characters.every((character) => character !== null)) return characters;
    }
    throw new Refusal("kanji_selection is not a list of single characters.");
  },
};

const WORD_FIELDS = Object.keys(FIELDS) as WordField[];

// An edit's old kanji choices are what the account holds, rows saved before choices were
// checked included, and the database compares the two: any list of text, left as it is.
// A broken character is refused, not cleaned: the account can't hold one, and the database
// can't read it, so the change would be sent again for ever.
function oldSelection(value: unknown): string[] | null {
  if (value === null) return null;
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw new Refusal("kanji_selection is not a list of text.");
  }
  if (value.some((entry) => BROKEN.test(entry))) {
    throw new Refusal("The old kanji choices have a broken character.");
  }
  return value;
}

const END_OF_9999 = Date.parse("9999-12-31T23:59:59.999Z");

/**
 * A time from 1970 to the end of 9999, in epoch ms, or null. Postgres refuses year 0 and
 * below, and near the far ends of what JavaScript reads, correctTimes would throw.
 */
function readTime(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const time = Date.parse(value);
  return time >= 0 && time <= END_OF_9999 ? time : null;
}

/** A change with only what the protocol names, its text cleaned. */
function readChange(change: Json & { id: string }): SyncChange {
  const { id, at, wordId, kind } = change;
  if (!isReviewId(id)) throw new Refusal("The change has no valid id.");
  if (!isReviewId(wordId)) throw new Refusal("The change has no valid word id.");
  const time = readTime(at);
  if (time === null) throw new Refusal("The change has no valid time.");
  const base = { id, at: new Date(time).toISOString(), wordId };

  if (kind === "deleteWord") return { ...base, kind };

  if (kind === "grade") {
    const deck = change.deck as DeckId;
    const grade = change.grade as Grade;
    if (!Object.hasOwn(DECKS, deck)) throw new Refusal("Unknown deck.");
    if (!GRADES.includes(grade)) throw new Refusal("Unknown grade.");
    const given = change.kanji ?? null;
    if (given !== null && typeof given !== "string") throw new Refusal("kanji is not text.");
    const kanji = DECKS[deck] === "kanji" ? oneCharacter(given) : null;
    if (DECKS[deck] === "kanji" && kanji === null) {
      throw new Refusal("The grade does not name one kanji.");
    }
    return { ...base, kind, deck, kanji, grade };
  }

  if (kind !== "addWord" && kind !== "editWord") throw new Refusal("Unknown kind of change.");
  const given = change.fields;
  if (!isObject(given)) throw new Refusal("The change has no fields.");

  if (kind === "addWord") {
    const fields = Object.fromEntries(WORD_FIELDS.map((f) => [f, FIELDS[f](given[f])]));
    return { ...base, kind, fields: fields as Pick<Vocab, WordField> };
  }

  const fields = Object.fromEntries(
    WORD_FIELDS.filter((f) => f in given).map((f) => {
      const edit = given[f];
      if (!isObject(edit)) throw new Refusal(`${f} has no old and new value.`);
      const from = f === "kanji_selection" ? oldSelection(edit.from) : FIELDS[f](edit.from);
      return [f, { from, to: FIELDS[f](edit.to) }];
    })
  );
  return { ...base, kind, fields };
}

export function parseSyncRequest(
  body: unknown
):
  | { ok: true; request: SyncRequest; refused: ChangeResult[]; blockedWordIds: string[] }
  | { ok: false; error: string } {
  const unreadable = (error: string) => ({ ok: false as const, error });
  if (!isObject(body)) return unreadable("The request is not an object.");
  const { userId, appVersion, sentAt, cursor, changes, recheck } = body;
  if (typeof userId !== "string" || !userId) return unreadable("userId is missing.");
  if (typeof appVersion !== "string") return unreadable("appVersion is missing.");
  if (typeof sentAt !== "string" || readTime(sentAt) === null) {
    return unreadable("sentAt is not a time.");
  }
  if (cursor !== null && typeof cursor !== "string") return unreadable("cursor is not text.");
  if (!Array.isArray(recheck)) return unreadable("recheck is not a list.");
  if (!Array.isArray(changes)) return unreadable("changes is not a list.");
  if (changes.length > MAX_CHANGES) return unreadable(`More than ${MAX_CHANGES} changes.`);

  const good: SyncChange[] = [];
  const refused: ChangeResult[] = [];
  const blockedWordIds: string[] = [];
  for (const change of changes) {
    // Without an id there is nothing to answer about.
    if (!isObject(change) || typeof change.id !== "string" || !change.id) {
      return unreadable("A change has no id.");
    }
    const { id } = change;
    try {
      good.push(readChange({ ...change, id }));
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      refused.push({ id, status: "refused", reason: error.message });
      // Later changes to a word that was never added must wait, not be "gone".
      if (change.kind === "addWord" && typeof change.wordId === "string") {
        blockedWordIds.push(change.wordId);
      }
    }
  }

  return {
    ok: true,
    request: {
      userId,
      appVersion,
      sentAt,
      cursor,
      changes: good,
      // An id the database can't hold would fail every sync.
      recheck: recheck.filter(isReviewId),
    },
    refused,
    blockedWordIds,
  };
}

/**
 * Put changes on the server's clock: move every time by the difference between
 * the phone's clock and ours, and date nothing in the future, or before 1970.
 */
export function correctTimes(changes: SyncChange[], sentAt: string, now: number): SyncChange[] {
  const difference = now - Date.parse(sentAt);
  // Under a minute is network delay. Beyond it, whole minutes give a change sent again the
  // same time (SYNC-4); floor, not round, so a phone that is ahead never lands in the future.
  const offset = Math.abs(difference) < 60_000 ? 0 : Math.floor(difference / 60_000) * 60_000;
  return changes.map((change) => {
    const made = Date.parse(change.at);
    // Not before 1970: a clock at the far end would give a year Postgres refuses.
    const at = Math.max(0, Math.min(made + offset, now));
    return at === made ? change : { ...change, at: new Date(at).toISOString() };
  });
}
