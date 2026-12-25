// ---------------------------------------------------------------------------
// The kanji look-ups of one sync request. The website's getKanji answers null
// for any failure at kanjiapi.dev and waits for ever; a sync has to tell "no
// such kanji" from "couldn't ask" (SRV-6), or an outage loses grades.
// ---------------------------------------------------------------------------

import type { SupabaseClient } from "@supabase/supabase-js";
import type { KanjiInfo } from "../types.ts";
import { getKanji } from "../kanjiapi.ts";

const WAIT_MS = 5_000;

/** `work`, or an error once `ms` have passed without an answer. */
export function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLate = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`No answer after ${ms} ms.`)), ms);
  });
  return Promise.race([work, tooLate]).finally(() => clearTimeout(timer));
}

async function lookUp(supabase: SupabaseClient, character: string): Promise<KanjiInfo | null> {
  const info = await getKanji(supabase, character);
  if (info) return info;
  // getKanji found nothing: ask once more, to learn why.
  const answer = await fetch(`https://kanjiapi.dev/v1/kanji/${encodeURIComponent(character)}`);
  if (answer.status === 404) return null;
  throw new Error(`kanjiapi.dev answered ${answer.status}.`);
}

/** @param until  when to stop looking anything up, in epoch ms */
export function kanjiInfo(until: number): {
  get(supabase: SupabaseClient, character: string): Promise<KanjiInfo | null>;
  failed: Set<string>;
} {
  const failed = new Set<string>();
  return {
    failed,
    async get(supabase, character) {
      try {
        if (Date.now() >= until) throw new Error("No time left to look up a kanji.");
        return await within(WAIT_MS, lookUp(supabase, character));
      } catch (error) {
        failed.add(character);
        throw error;
      }
    },
  };
}
