// ---------------------------------------------------------------------------
// What a grade does to a card's schedule. The sync call and the phone app both
// use this, so they can't disagree. The app has an exact copy of this file.
//
// The website's two review calls still carry the same rule, minus the late
// grade (they stamp the time of arrival, so none of theirs is late):
//   app/api/vocab/[id]/review/route.ts
//   app/api/kanji-cards/[id]/review/route.ts
// A change to the rule must be made in all three places.
// ---------------------------------------------------------------------------

import { DECK_TUNING, type DeckId } from "./decks.ts";
import { isEarly, schedule, type Grade, type ReviewLog, type SrsState } from "./srs.ts";

const DAY_MS = 86_400_000;

/**
 * @param prev  the card's SRS state for this deck
 * @param at    when the grade was made, in epoch ms
 */
export function planReview(
  prev: SrsState,
  grade: Grade,
  at: number,
  deck: DeckId
): { applySchedule: boolean; next: SrsState; log: ReviewLog } {
  const latest = prev.last_reviewed_at ? Date.parse(prev.last_reviewed_at) : null;
  // Made before the card's latest review: it arrived after a newer one.
  const late = latest !== null && at < latest;
  // A card not due yet is practice, so cramming can't inflate its interval.
  const applySchedule = !late && !isEarly(prev, at);
  if (applySchedule) {
    return { applySchedule, ...schedule(prev, grade, at, DECK_TUNING[deck]) };
  }
  return {
    applySchedule,
    next: prev,
    log: {
      interval_before: prev.interval_days,
      interval_after: prev.interval_days,
      ease_after: prev.ease,
      elapsed_days: latest === null || late ? null : (at - latest) / DAY_MS,
    },
  };
}
