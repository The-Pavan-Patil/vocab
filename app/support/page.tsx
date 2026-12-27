import type { Metadata } from "next";
import Link from "next/link";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { CONTACT_EMAIL } from "@/lib/site-details";

export const metadata: Metadata = {
  title: "Support — 日本語 Vocab",
  description: "How to get help with 日本語 Vocab.",
};

const LINK =
  "font-medium text-primary underline underline-offset-4 hover:decoration-2";

export default function SupportPage() {
  return (
    <main className="flex min-h-full flex-1 items-center justify-center p-4">
      <Card className="w-full max-w-sm">
        <CardHeader className="text-center">
          <div className="mb-1 text-xl font-semibold tracking-tight">
            <span lang="ja" translate="no" className="jp">日本語</span>{" "}
            <span className="text-muted-foreground font-normal">Vocab</span>
          </div>
          <CardTitle>
            <h1>Support</h1>
          </CardTitle>
          <CardDescription>Help with the website and the app.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4 break-words">
          <p>
            Email us at{" "}
            <a className={LINK} href={`mailto:${CONTACT_EMAIL}`}>
              {CONTACT_EMAIL}
            </a>
            .
          </p>
          <p>
            Tell us what you were doing, what happened, and whether you use the
            website or the app. Never send us your password.
          </p>
          <p>
            Forgot your password? Choose “Forgot password?” where you{" "}
            <Link className={LINK} href="/login">
              sign in
            </Link>
            .
          </p>
          <div className="space-y-2 text-center text-muted-foreground">
            <p>
              <Link className={LINK} href="/privacy">
                Privacy policy
              </Link>
            </p>
            <p>
              <Link className={LINK} href="/delete-account">
                Delete your account
              </Link>
            </p>
          </div>
        </CardContent>
      </Card>
    </main>
  );
}
