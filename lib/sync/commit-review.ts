// ---------------------------------------------------------------------------
// One grade from a phone, saved on the word or the kanji card it was made on,
// with the time it was made (SRV-3). The change's id is the review id, so the
// database counts a grade that is sent twice only once.
// ---------------------------------------------------------------------------

import type { SupabaseClient } from "@supabase/supabase-js";
import { readSrs, type DeckId } from "../decks.ts";
import { planReview } from "../review-plan.ts";
import type { Grade } from "../srs.ts";

const RETRIES = 3;

export async function commitReview(
  supabase: SupabaseClient,
  userId: string,
  review: {
    deck: DeckId;
    /** The word for the two word decks, the kanji card for the other two. */
    id: string;
    grade: Grade;
    at: string;
    reviewId: string;
  }
): Promise<"done" | "gone"> {
  const { deck, id, grade, at, reviewId } = review;
  const onCard = deck === "smart-kanji" || deck === "all-kanji";

  for (let retry = 0; ; retry++) {
    const { data: card, error: readError } = await supabase
      .from(onCard ? "kanji_cards" : "vocab")
      .select("*")
      .eq("user_id", userId)
      .eq("id", id)
      .maybeSingle();
    if (readError) throw readError;
    if (!card) return "gone";

    const prev = readSrs(card, deck);
    const { applySchedule, next, log } = planReview(prev, grade, Date.parse(at), deck);
    const target = onCard
      ? // p_deck is left out for Smart Kanji, the function's default.
        { p_card_id: id, ...(deck === "all-kanji" ? { p_deck: "all" } : {}) }
      : { p_vocab_id: id, p_mode: deck === "word-kanji" ? "kanji" : "word" };
    const { data: saved, error } = await supabase
      .rpc(onCard ? "commit_kanji_card_review" : "commit_vocab_review", {
        ...target,
        p_expected_last_reviewed_at: prev.last_reviewed_at,
        p_apply_schedule: applySchedule,
        p_ease: next.ease,
        p_interval_days: next.interval_days,
        p_reps: next.reps,
        p_lapses: next.lapses,
        p_state: next.state,
        p_due_at: next.due_at,
        p_last_reviewed_at: next.last_reviewed_at,
        p_grade: grade,
        p_interval_before: log.interval_before,
        p_interval_after: log.interval_after,
        p_ease_after: log.ease_after,
        p_elapsed_days: log.elapsed_days,
        p_reviewed_at: at,
        p_client_review_id: reviewId,
      })
      .maybeSingle();
    if (!error) return saved ? "done" : "gone";
    // 40001: the card was graded between the read and the save. Read it again.
    if (error.code !== "40001" || retry === RETRIES) throw error;
  }
}
