"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  isAuthRetryableFetchError,
  type AuthError,
  type User,
} from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/client";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import {
  CONTACT_EMAIL,
  DATA_RETENTION,
  DEVELOPER_NAME,
} from "@/lib/site-details";

const LINK =
  "font-medium text-primary underline underline-offset-4 hover:decoration-2";

// The shared button is one line of a fixed height. With large text these labels
// have to wrap, and the button grow with them.
const BUTTON = "h-auto min-h-9 w-full py-1.5 whitespace-normal";

const NO_CONNECTION = "No connection. Check your internet and try again.";

// A request that never left comes back as the browser's own "Failed to fetch"
// (status 0).
const plainMessage = (error: AuthError) =>
  isAuthRetryableFetchError(error) && error.status === 0
    ? NO_CONNECTION
    : error.message;

// A line may break between the two words, never inside 日本語.
const APP_NAME = (
  <>
    <span lang="ja" translate="no" className="jp whitespace-nowrap">
      日本語
    </span>{" "}
    Vocab
  </>
);

type Busy = "password" | "google" | "apple" | "delete" | "signout";

const usesApple = (user: User) =>
  Boolean(user.app_metadata.providers?.includes("apple"));

// Another tab can sign in to another account, or sign out, while this one
// still shows the first.
const accountChanged = (now: User | null) =>
  now
    ? "The signed-in account changed. Nothing was deleted. Check the address before you delete."
    : "You were signed out. Nothing was deleted. Sign in again.";

// Who is signed in to this browser right now, or undefined if that can't be
// told (the session needed renewing and there was no connection).
async function currentUser() {
  const { data, error } = await createClient().auth.getSession();
  return error ? undefined : (data.session?.user ?? null);
}

// Only Apple can end the app's access after deleting on the web (DEL-7).
function RemoveFromApple() {
  return (
    <p>
      Remove the app from your Apple account: on an iPhone, open Settings, tap
      your name, then “Sign in with Apple”, choose {APP_NAME} and stop using it.
    </p>
  );
}

// The app stores ask for a way to delete an account without the app (DEL-4).
// Open to signed-out people, with its own sign-in: /login has no Google or
// Apple button, and leads to the word list.
export default function DeleteAccountPage() {
  // undefined until the browser has said who is signed in.
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [deleted, setDeleted] = useState<{ apple: boolean } | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState<Busy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const noticeRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    createClient()
      .auth.getUser()
      .then(({ data }) => {
        setUser(data.user);
        // /auth/callback sends a failed or cancelled Google or Apple sign-in
        // back here with ?error=sign_in.
        const params = new URLSearchParams(window.location.search);
        if (params.get("error") === "sign_in") {
          setError("Signing in didn’t work. Try again.");
          window.history.replaceState(null, "", window.location.pathname);
        }
      });
  }, []);

  // Coming back to this tab: show who is signed in now.
  useEffect(() => {
    if (user === undefined) return;
    async function recheck() {
      if (document.visibilityState !== "visible") return;
      const now = await currentUser();
      if (now === undefined || now?.id === user?.id) return;
      setUser(now);
      setError(user ? accountChanged(now) : null);
    }
    document.addEventListener("visibilitychange", recheck);
    return () => document.removeEventListener("visibilitychange", recheck);
  }, [user]);

  // Coming back from Google or Apple with the Back button can restore the page
  // with its buttons still busy.
  useEffect(() => {
    function onPageShow(event: PageTransitionEvent) {
      if (event.persisted) setBusy(null);
    }
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  // The buttons are gone once the account is, so move focus to what is left.
  useEffect(() => {
    if (deleted) noticeRef.current?.focus();
  }, [deleted]);

  function start(action: Busy) {
    setBusy(action);
    setError(null);
  }

  function fail(message: string) {
    setError(message);
    setBusy(null);
  }

  async function signIn(e: React.FormEvent) {
    e.preventDefault();
    start("password");
    const { data, error } = await createClient().auth.signInWithPassword({
      email,
      password,
    });
    if (error) return fail(plainMessage(error));
    setPassword("");
    setUser(data.user);
    setBusy(null);
  }

  async function continueWith(provider: "google" | "apple") {
    start(provider);
    // These sign-ins leave the page: with no network that ends on the browser's
    // own error page, so say it here instead.
    if (!navigator.onLine) return fail(NO_CONNECTION);
    const { error } = await createClient().auth.signInWithOAuth({
      provider,
      options: {
        redirectTo: `${window.location.origin}/auth/callback?next=/delete-account`,
        // Otherwise Google picks the last account without asking.
        queryParams:
          provider === "google" ? { prompt: "select_account" } : undefined,
      },
    });
    if (error) fail(plainMessage(error));
  }

  async function signOut() {
    start("signout");
    const { error } = await createClient().auth.signOut({ scope: "local" });
    if (error) return fail(plainMessage(error));
    setUser(null);
    setBusy(null);
  }

  async function deleteAccount(shown: User) {
    start("delete");
    const tryAgain = "Couldn’t delete your account. Try again.";
    // The server deletes whoever the cookie belongs to, so make sure that is
    // still the account on screen. It checks userId too, for a switch after this.
    const now = await currentUser();
    if (now === undefined) return fail(tryAgain);
    if (now?.id !== shown.id) {
      setUser(now);
      return fail(accountChanged(now));
    }
    const response = await fetch("/api/account", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: shown.id }),
    }).catch(() => null);
    if (response?.status === 409) {
      const latest = await currentUser();
      if (latest !== undefined) setUser(latest);
      return fail(accountChanged(latest === undefined ? shown : latest));
    }
    if (response?.status === 401) {
      setUser(null);
      return fail("Your sign-in has expired. Sign in again.");
    }
    if (!response?.ok) return fail(tryAgain);
    // Forget the session in this browser; the account behind it is gone.
    await createClient().auth.signOut({ scope: "local" });
    setDeleted({ apple: usesApple(shown) });
  }

  const errorAlert = error && (
    <Alert variant="destructive">
      <AlertDescription>{error}</AlertDescription>
    </Alert>
  );

  return (
    <main className="flex min-h-full flex-1 items-center justify-center p-4">
      <Card className="w-full max-w-sm">
        <CardHeader className="text-center">
          <div className="mb-1 text-xl font-semibold tracking-tight">
            <span lang="ja" translate="no" className="jp">日本語</span>{" "}
            <span className="text-muted-foreground font-normal">Vocab</span>
          </div>
          <CardTitle>
            <h1>
              {deleted ? "Your account was deleted" : "Delete your account?"}
            </h1>
          </CardTitle>
          {!deleted && (
            <CardDescription>
              This permanently deletes your words, kanji cards and review
              history, in the app and on the web. It can’t be undone.
            </CardDescription>
          )}
        </CardHeader>
        <CardContent className="space-y-6 break-words">
          {deleted ? (
            <div ref={noticeRef} tabIndex={-1} className="space-y-4 outline-none">
              <p>
                Your words, kanji cards and review history were deleted with it.
              </p>
              {deleted.apple && <RemoveFromApple />}
            </div>
          ) : (
            <>
              <ol className="list-decimal space-y-1 pl-5">
                <li>Sign in with the account you want to delete.</li>
                <li>Check that the email address shown is yours.</li>
                <li>Choose “Delete account”.</li>
              </ol>

              {user === undefined ? (
                <Spinner className="mx-auto" />
              ) : user ? (
                <div className="space-y-4">
                  <p>
                    Signed in as{" "}
                    <strong className="break-all">{user.email}</strong>. Delete
                    this account?
                  </p>
                  {usesApple(user) && <RemoveFromApple />}
                  {errorAlert}
                  <Button
                    variant="destructive"
                    size="lg"
                    className={BUTTON}
                    disabled={busy !== null}
                    onClick={() => deleteAccount(user)}
                  >
                    {busy === "delete" && (
                      <Spinner data-icon="inline-start" aria-hidden />
                    )}
                    {busy === "delete"
                      ? "Deleting your account…"
                      : "Delete account"}
                  </Button>
                  <p className="text-center text-muted-foreground">
                    Not the account you mean?{" "}
                    <button
                      type="button"
                      className={LINK}
                      disabled={busy !== null}
                      onClick={signOut}
                    >
                      Sign out
                    </button>
                  </p>
                </div>
              ) : (
                <form onSubmit={signIn}>
                  <FieldGroup>
                    <Field>
                      <FieldLabel htmlFor="email">Email</FieldLabel>
                      <Input
                        id="email"
                        name="email"
                        type="email"
                        autoComplete="email"
                        spellCheck={false}
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        required
                      />
                    </Field>
                    <Field>
                      <FieldLabel htmlFor="password">Password</FieldLabel>
                      <Input
                        id="password"
                        name="password"
                        type="password"
                        autoComplete="current-password"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        required
                      />
                    </Field>
                    {errorAlert}
                    <Button
                      type="submit"
                      size="lg"
                      className={BUTTON}
                      disabled={busy !== null}
                    >
                      {busy === "password" && (
                        <Spinner data-icon="inline-start" aria-hidden />
                      )}
                      {busy === "password" ? "Signing in…" : "Sign in"}
                    </Button>
                    <p className="text-center text-muted-foreground">
                      <Link className={LINK} href="/login">
                        Forgot password?
                      </Link>
                    </p>
                    {(["google", "apple"] as const).map((provider) => (
                      <Button
                        key={provider}
                        type="button"
                        variant="outline"
                        size="lg"
                        className={BUTTON}
                        disabled={busy !== null}
                        onClick={() => continueWith(provider)}
                      >
                        {busy === provider && (
                          <Spinner data-icon="inline-start" aria-hidden />
                        )}
                        Continue with{" "}
                        {provider === "google" ? "Google" : "Apple"}
                      </Button>
                    ))}
                  </FieldGroup>
                </form>
              )}
            </>
          )}

          <div className="space-y-2 text-muted-foreground">
            <p>Developer: {DEVELOPER_NAME}</p>
            <p>
              Contact:{" "}
              <a className={LINK} href={`mailto:${CONTACT_EMAIL}`}>
                {CONTACT_EMAIL}
              </a>
            </p>
            <p>
              How long data is kept after an account is deleted, backups and
              crash reports included: {DATA_RETENTION}
            </p>
          </div>

          <div className="space-y-2 text-center text-muted-foreground">
            <p>
              <Link className={LINK} href="/privacy">
                Privacy policy
              </Link>
            </p>
            <p>
              <Link className={LINK} href="/support">
                Support
              </Link>
            </p>
          </div>
        </CardContent>
      </Card>
    </main>
  );
}
