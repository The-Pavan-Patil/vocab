import { NextResponse } from "next/server";
import { revokeApple } from "@/lib/apple-revoke";
import { requireUser } from "@/lib/supabase/require-user";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// DELETE /api/account — deletes the signed-in account and everything in it
// (DEL-4). The iPhone app also sends `appleCode`, so the app's access at Apple
// ends first (DEL-7). If that fails, the account is deleted all the same.
export async function DELETE(request: Request) {
  const auth = await requireUser();
  if ("response" in auth) return auth.response;

  // The body is optional.
  const body = await request.json().catch(() => null);
  const appleCode: unknown = body?.appleCode;
  if (typeof appleCode === "string" && appleCode) await revokeApple(appleCode);

  const { error } = await auth.supabase.rpc("delete_own_account");
  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
