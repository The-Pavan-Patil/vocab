import { NextResponse } from "next/server";
import { checkRateLimit } from "@vercel/firewall";
import { requireUser } from "@/lib/supabase/require-user";
import { applyChanges } from "@/lib/sync/apply";
import { changesSince } from "@/lib/sync/pull";
import { handleSync } from "@/lib/sync/handle";
import { withServerTiming } from "@/lib/server-timing";

export const runtime = "nodejs";
// New changes stop starting 40 seconds in (lib/sync/handle.ts).
export const maxDuration = 60;

// POST /api/sync — the phone app sends its waiting changes and gets back what
// changed in the account. The logic is in lib/sync/handle.ts.
export const POST = withServerTiming(async function POST(request: Request) {
  const auth = await requireUser();
  if ("response" in auth) return auth.response;
  const { supabase, user } = auth;

  // A body that isn't JSON is one handleSync can't read: it answers 400.
  const body: unknown = await request.json().catch(() => null);

  try {
    const { status, json } = await handleSync(body, {
      userId: user.id,
      now: Date.now,
      // The "sync" rule in the Vercel dashboard. Throws where Vercel can't be reached.
      isLimited: async () =>
        (await checkRateLimit("sync", { request, rateLimitKey: user.id })).rateLimited,
      apply: (input) => applyChanges(supabase, input),
      pull: (userId, cursor, alwaysInclude) => changesSince(supabase, userId, cursor, alwaysInclude),
    });
    return NextResponse.json(json, { status });
  } catch (error) {
    return NextResponse.json({ error: (error as Error).message }, { status: 500 });
  }
});
