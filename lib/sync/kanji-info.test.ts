import { test } from "node:test";
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import { kanjiInfo } from "./kanji-info.ts";

// The `kanji` cache table: what's in `cached` is found, and writes are dropped.
function fakeDb(cached: Record<string, unknown> | null = null) {
  const query = {
    select: () => query,
    eq: () => query,
    maybeSingle: async () => ({ data: cached, error: null }),
    upsert: async () => ({ error: null }),
  };
  return { from: () => query } as unknown as SupabaseClient;
}

type Answer = (url: string) => Response | Promise<Response>;
function kanjiApi(t: { mock: typeof import("node:test").mock }, answer: Answer) {
  return t.mock.method(globalThis, "fetch", async (url: string | URL | Request) =>
    answer(String(url))
  );
}
const status = (code: number) => () => new Response("", { status: code });
const inAMinute = () => Date.now() + 60_000;

test("a kanji in the cache is answered without asking kanjiapi.dev", async (t) => {
  const fetched = kanjiApi(t, status(500));
  const look = kanjiInfo(inAMinute());
  const info = await look.get(fakeDb({ character: "食", jlpt: 5 }), "食");
  assert.equal(info?.jlpt, 5);
  assert.equal(fetched.mock.callCount(), 0);
  assert.equal(look.failed.size, 0);
});

test("a 404 is a real answer: null", async (t) => {
  kanjiApi(t, status(404));
  const look = kanjiInfo(inAMinute());
  assert.equal(await look.get(fakeDb(), "々"), null);
  assert.equal(look.failed.size, 0);
});

test("a 500 is an error, and the kanji is in failed", async (t) => {
  kanjiApi(t, status(500));
  const look = kanjiInfo(inAMinute());
  await assert.rejects(look.get(fakeDb(), "食"));
  assert.deepEqual([...look.failed], ["食"]);
});

test("a network fault is an error, and the kanji is in failed", async (t) => {
  kanjiApi(t, () => Promise.reject(new TypeError("fetch failed")));
  const look = kanjiInfo(inAMinute());
  await assert.rejects(look.get(fakeDb(), "食"));
  assert.deepEqual([...look.failed], ["食"]);
});

test("5 seconds without an answer is an error, and the kanji is in failed", async (t) => {
  kanjiApi(t, () => new Promise<Response>(() => {}));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const look = kanjiInfo(inAMinute());
  let settled = false;
  const answer = look.get(fakeDb(), "食").finally(() => (settled = true));
  answer.catch(() => {});
  const turn = () => new Promise((resolve) => setImmediate(resolve));

  await turn();
  t.mock.timers.tick(4999);
  await turn();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  await assert.rejects(answer);
  assert.deepEqual([...look.failed], ["食"]);
});

test("once until has passed it fails at once, without asking", async (t) => {
  const fetched = kanjiApi(t, status(404));
  const look = kanjiInfo(Date.now() - 1);
  await assert.rejects(look.get(fakeDb({ character: "食" }), "食"));
  assert.equal(fetched.mock.callCount(), 0);
  assert.deepEqual([...look.failed], ["食"]);
});
