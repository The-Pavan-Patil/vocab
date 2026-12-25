import { test } from "node:test";
import assert from "node:assert/strict";
import { planReview } from "./review-plan.ts";
import { DECK_TUNING } from "./decks.ts";
import { schedule, type SrsState } from "./srs.ts";

const DAY = 86_400_000;
const monday = Date.parse("2026-12-21T09:00:00.000Z");
const now = Date.parse("2026-12-23T09:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

// Two passes in: the next one takes the deck's own second step.
const card = (over: Partial<SrsState>): SrsState => ({
  ease: 2.5,
  interval_days: 1,
  reps: 1,
  lapses: 0,
  state: "review",
  due_at: iso(now - DAY),
  last_reviewed_at: iso(now - 2 * DAY),
  ...over,
});
const due = card({});
const notDue = card({ due_at: iso(now + 3 * DAY) });
const reviewedTuesday = card({
  due_at: iso(monday + 7 * DAY),
  last_reviewed_at: iso(monday + DAY),
});

test("a due card gets exactly what schedule() gives", () => {
  assert.deepEqual(planReview(due, "right", now, "vocab"), { applySchedule: true, ...schedule(due, "right", now, DECK_TUNING.vocab) });
});

test("each deck is scheduled with its own tuning", () => {
  const planned = planReview(due, "right", now, "smart-kanji");
  assert.deepEqual(planned.next, schedule(due, "right", now, DECK_TUNING["smart-kanji"]).next);
  assert.equal(planned.next.interval_days, 4);
});

test("a card that isn't due yet is recorded and its schedule left alone", () => {
  assert.equal(planReview(notDue, "right", now, "vocab").applySchedule, false);
  assert.deepEqual(planReview(notDue, "right", now, "vocab").next, notDue);
  assert.deepEqual(planReview(notDue, "right", now, "vocab").log, {
    interval_before: 1,
    interval_after: 1,
    ease_after: 2.5,
    elapsed_days: 2,
  });
});

test("a grade made before the card's latest review doesn't move it", () => {
  const late = planReview(reviewedTuesday, "right", monday, "vocab");
  assert.equal(late.applySchedule, false);
  assert.equal(late.log.elapsed_days, null);
  assert.deepEqual(late.next, reviewedTuesday);
});

test("a late grade stays late even if the card was due by then", () => {
  const overdue = card({ due_at: iso(monday - DAY), last_reviewed_at: iso(monday + DAY) });
  assert.equal(planReview(overdue, "wrong", monday, "vocab").applySchedule, false);
});

test("a new card is scheduled, with no waiting time", () => {
  const fresh = card({ interval_days: 0, reps: 0, state: "new", due_at: null, last_reviewed_at: null });
  const planned = planReview(fresh, "remember", now, "vocab");
  assert.equal(planned.applySchedule, true);
  assert.equal(planned.log.elapsed_days, null);
});
