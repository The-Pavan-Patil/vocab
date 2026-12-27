// ---------------------------------------------------------------------------
// The changes a phone sends, saved in the order they were made. Each one gets
// its own answer: a bad one doesn't hold up the rest (SRV-12), and a fault
// puts off only that word's later changes.
//
// Only changes that went through parseSyncRequest may come in here: the
// database functions trust what they are given.
// ---------------------------------------------------------------------------

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Vocab } from "../types.ts";
import { getCachedKanji } from "../kanjiapi.ts";
import { syncKanjiCards } from "../kanji-sync.ts";
import { kanjiChars } from "../kanji-deck.ts";
import { selectionForWord } from "../kanji-selection.ts";
import { segment } from "../furigana.ts";
import { commitReview } from "./commit-review.ts";
import { kanjiInfo } from "./kanji-info.ts";
import type { ChangeResult, SyncChange, SyncResponse, WordField } from "./protocol.ts";

/** Kanji look-ups stop this long before the changes do. */
const LOOKUP_MARGIN_MS = 20_000;
const IDS_PER_READ = 100;

type Outcome = Pick<ChangeResult, "status" | "reason"> & {
  /** Fields the database kept its own value in, before they are given to a change. */
  replaced?: WordField[];
};
type Add = Extract<SyncChange, { kind: "addWord" }>;
/** An "add" as it is saved, with when the text it took from later edits was typed, by field. */
type FoldedAdd = Add["fields"] & { edit_times?: Record<string, string[]> };
type GradeChange = Extract<SyncChange, { kind: "grade" }>;

/**
 * Fold the request (SRV-13): an "add" takes in the later edits to its word, and
 * an "add" that is deleted later in the request is not made. Without this,
 * adding a word the account already has and then deleting or renaming it would
 * hit the account's own copy (SYNC-15).
 */
function fold(changes: SyncChange[]) {
  /** The fields each "add" saves, by change id. */
  const fields = new Map<string, FoldedAdd>();
  /** Edits whose values an "add" took in. */
  const folded = new Set<string>();
  /** Changes to a word that is added and deleted again: nothing to do for them. */
  const moot = new Set<string>();
  const open = new Map<string, { add: FoldedAdd; ids: string[] }>();
  for (const change of changes) {
    const word = open.get(change.wordId);
    if (change.kind === "addWord") {
      const own: FoldedAdd = { ...change.fields };
      fields.set(change.id, own);
      open.set(change.wordId, { add: own, ids: [change.id] });
    } else if (word && change.kind === "deleteWord") {
      for (const id of word.ids) moot.add(id);
      open.delete(change.wordId);
    } else if (word) {
      word.ids.push(change.id);
      if (change.kind === "editWord") {
        folded.add(change.id);
        for (const [field, edit] of Object.entries(change.fields)) {
          Object.assign(word.add, { [field]: edit.to });
          // Saved with its field, or an older edit made elsewhere would later replace it.
          ((word.add.edit_times ??= {})[field] ??= []).push(change.at);
        }
      }
    }
  }
  return { fields, folded, moot };
}

/** The kanji of a word that become cards, as syncKanjiCards picks them. */
function studied(word: Vocab): string[] {
  if (!word.study_as_kanji) return [];
  return Array.isArray(word.kanji_selection)
    ? selectionForWord(word.kanji, word.kanji_selection) ?? []
    : kanjiChars(word.kanji);
}

/** What to answer when the database, or the way to it, failed. */
function failure(error: unknown, change: SyncChange): Outcome {
  const { code = "", message = "" } = error as { code?: string; message?: string };
  // The grade was saved by an earlier request whose answer was lost.
  if (change.kind === "grade" && message.includes("already used for another review")) {
    return { status: "done" };
  }
  // Class 22 and a broken check: the value itself is wrong, and always will be.
  if (code.startsWith("22") || code === "23514") {
    return { status: "refused", reason: "One of its values can’t be saved." };
  }
  console.error("sync: a change was put off", code, message);
  return { status: "later" };
}

export async function applyChanges(
  supabase: SupabaseClient,
  input: {
    userId: string;
    changes: SyncChange[];
    recheck: string[];
    blockedWordIds: string[];
    deadline: number;
  }
): Promise<Pick<SyncResponse, "results" | "merged" | "recheck"> & { touched: string[] }> {
  const { userId, changes, recheck, blockedWordIds, deadline } = input;
  const { fields, folded, moot } = fold(changes);
  const merged: Record<string, string> = {};
  /** The account's id of a word the request names. */
  const idOf = (wordId: string) => (Object.hasOwn(merged, wordId) ? merged[wordId] : wordId);
  /** Words whose later changes have to wait. */
  const waiting = new Set(blockedWordIds);
  /** Words whose kanji cards are to be rebuilt, and those where that failed. */
  const pending = new Set(recheck);
  const unbuilt = new Set<string>();
  const kanji = kanjiInfo(deadline - LOOKUP_MARGIN_MS);

  async function readWords(ids: string[]): Promise<Vocab[]> {
    const words: Vocab[] = [];
    for (let i = 0; i < ids.length; i += IDS_PER_READ) {
      const { data, error } = await supabase
        .from("vocab")
        .select("*")
        .eq("user_id", userId)
        .in("id", ids.slice(i, i + IDS_PER_READ));
      if (error) throw error;
      words.push(...(data as Vocab[]));
    }
    return words;
  }

  /** Rebuild the kanji cards of the pending words. A failure never stops the changes. */
  async function rebuild() {
    const ids = [...pending];
    pending.clear();
    if (ids.length === 0) return;
    for (const id of ids) unbuilt.delete(id);
    const dependencies = { getKanji: kanji.get, segment, getCachedKanji };
    try {
      const words = await readWords(ids);
      try {
        await syncKanjiCards(supabase, userId, words, { dependencies });
      } catch (error) {
        if (kanji.failed.size === 0) throw error;
        // One failed look-up stops the whole call: go again without its words.
        const held = new Set(words.filter((w) => studied(w).some((c) => kanji.failed.has(c))));
        await syncKanjiCards(supabase, userId, words.filter((w) => !held.has(w)), { dependencies });
        for (const word of held) unbuilt.add(word.id);
      }
    } catch (error) {
      console.error("sync: kanji cards weren't rebuilt", (error as Error).message);
      for (const id of ids) unbuilt.add(id);
    }
  }

  async function addWord(change: Add): Promise<Outcome> {
    const { data, error } = await supabase.rpc("sync_add_word", {
      p_id: change.wordId,
      p_at: change.at,
      p_fields: fields.get(change.id),
    });
    if (error) throw error;
    if (data.status !== "done") return { status: data.status };
    if (data.wordId !== change.wordId) merged[change.wordId] = data.wordId;
    pending.add(data.wordId);
    return { status: "done", replaced: data.replaced };
  }

  async function editWord(change: Extract<SyncChange, { kind: "editWord" }>): Promise<Outcome> {
    const id = idOf(change.wordId);
    const { data, error } = await supabase.rpc("sync_edit_word", {
      p_id: id,
      p_at: change.at,
      p_changes: change.fields,
    });
    if (error) throw error;
    if (data.status === "refused") {
      // "duplicate" is the only rule sync_edit_word has.
      return { status: "refused", reason: "The word is already in your account." };
    }
    if (data.status !== "done") return { status: data.status };
    pending.add(id);
    return { status: "done", replaced: data.replaced };
  }

  async function deleteWord(change: SyncChange): Promise<Outcome> {
    const { error } = await supabase
      .from("vocab")
      .delete()
      .eq("user_id", userId)
      .eq("id", idOf(change.wordId));
    if (error) throw error;
    return { status: "done" };
  }

  async function findCard(wordId: string, character: string): Promise<string | null> {
    const { data, error } = await supabase
      .from("kanji_cards")
      .select("id")
      .eq("user_id", userId)
      .eq("vocab_id", wordId)
      .eq("character", character)
      .maybeSingle();
    if (error) throw error;
    return data?.id ?? null;
  }

  async function gradeWord(change: GradeChange): Promise<Outcome> {
    const { deck, grade, at, id: reviewId } = change;
    const wordId = idOf(change.wordId);
    const review = { deck, grade, at, reviewId };
    // Only the two kanji decks name a kanji.
    if (change.kanji === null) {
      return { status: await commitReview(supabase, userId, { ...review, id: wordId }) };
    }
    const character = change.kanji;
    if (pending.has(wordId)) await rebuild();
    let cardId = await findCard(wordId, character);
    if (!cardId) {
      const [word] = await readWords([wordId]);
      if (!word) return { status: "gone" };
      if (unbuilt.has(wordId) || kanji.failed.has(character)) return { status: "later" };
      let info;
      try {
        info = await kanji.get(supabase, character);
      } catch {
        return { status: "later" };
      }
      if (!info) return { status: "refused", reason: `“${character}” is not a known kanji.` };
      // Kanji study was turned off, or the word corrected, before the grade
      // arrived. It still counts (SYNC-9), on a card that isn't active.
      const { error } = await supabase.from("kanji_cards").upsert(
        {
          user_id: userId,
          vocab_id: wordId,
          character,
          active: false,
          jlpt: info.jlpt,
          word: word.kanji,
          word_meaning: word.english,
          word_sentence: word.sentence,
        },
        { onConflict: "user_id,vocab_id,character", ignoreDuplicates: true }
      );
      if (error) throw error;
      cardId = await findCard(wordId, character);
      if (!cardId) return { status: "gone" };
    }
    return { status: await commitReview(supabase, userId, { ...review, id: cardId }) };
  }

  async function run(change: SyncChange): Promise<Outcome> {
    // Nothing to send, so neither time nor a fault can put these off.
    if (moot.has(change.id)) return { status: "done" };
    // The "add" carried this edit into the account's word, which keeps its own
    // text. Sent again on its own, it would overwrite that text.
    if (folded.has(change.id) && Object.hasOwn(merged, change.wordId)) return { status: "done" };
    if (waiting.has(change.wordId)) return { status: "later" };
    if (Date.now() >= deadline) return { status: "later" };
    let outcome: Outcome;
    try {
      if (change.kind === "addWord") outcome = await addWord(change);
      else if (change.kind === "editWord") outcome = await editWord(change);
      else if (change.kind === "deleteWord") outcome = await deleteWord(change);
      else outcome = await gradeWord(change);
    } catch (error) {
      outcome = failure(error, change);
      // What comes after depends on it, and has to stay in order.
      if (outcome.status === "later") waiting.add(change.wordId);
    }
    // A word that was never added: its changes wait with it, they aren't "gone".
    if (change.kind === "addWord" && (outcome.status === "refused" || outcome.status === "later")) {
      waiting.add(change.wordId);
    }
    return outcome;
  }

  const outcomes: Outcome[] = [];
  for (const change of changes) outcomes.push(await run(change));
  await rebuild();

  // A replaced field is reported on the last change that set it, and on no
  // other: what a later change overwrote was the person's own (SYNC-14).
  // By the id the request names: an "add" merged into a word speaks only for the
  // word the phone added, not for the account's, which the request may edit too.
  const lastSetter = new Map<string, number>();
  const key = (change: SyncChange, field: string) => `${change.wordId} ${field}`;
  changes.forEach((change, i) => {
    if (change.kind !== "addWord" && change.kind !== "editWord") return;
    for (const field of Object.keys(change.fields)) lastSetter.set(key(change, field), i);
  });
  const replaced: WordField[][] = changes.map(() => []);
  outcomes.forEach((outcome, i) => {
    for (const field of outcome.replaced ?? []) {
      const last = lastSetter.get(key(changes[i], field))!;
      // An "add" speaks for the edits it took in.
      if (last === i || changes[i].kind === "addWord") replaced[last].push(field);
    }
  });

  return {
    results: changes.map(({ id }, i) => {
      const { status, reason } = outcomes[i];
      return {
        id,
        status,
        ...(reason ? { reason } : {}),
        ...(replaced[i].length ? { replaced: replaced[i] } : {}),
      };
    }),
    merged,
    recheck: [...unbuilt],
    touched: [...new Set([...changes.map((c) => idOf(c.wordId)), ...recheck])],
  };
}
