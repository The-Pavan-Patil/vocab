import type { Metadata } from "next";
import Link from "next/link";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  CONTACT_EMAIL,
  DATA_RETENTION,
  DEVELOPER_NAME,
} from "@/lib/site-details";

export const metadata: Metadata = {
  title: "Privacy policy — 日本語 Vocab",
  description: "What 日本語 Vocab collects, who handles it and how to delete it.",
};

const LINK =
  "font-medium text-primary underline underline-offset-4 hover:decoration-2";

// A line may break between the two words, never inside 日本語.
const APP_NAME = (
  <>
    <span lang="ja" translate="no" className="jp whitespace-nowrap">
      日本語
    </span>{" "}
    Vocab
  </>
);

function Section({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section className="space-y-2">
      <h2 className="text-base leading-snug font-medium">{title}</h2>
      {children}
    </section>
  );
}

function List({ children }: { children: React.ReactNode }) {
  return <ul className="list-disc space-y-1 pl-5">{children}</ul>;
}

export default function PrivacyPage() {
  return (
    <main className="flex min-h-full flex-1 items-center justify-center p-4">
      <Card className="w-full max-w-sm">
        <CardHeader className="text-center">
          <div className="mb-1 text-xl font-semibold tracking-tight">
            <span lang="ja" translate="no" className="jp">日本語</span>{" "}
            <span className="text-muted-foreground font-normal">Vocab</span>
          </div>
          <CardTitle>
            <h1>Privacy policy</h1>
          </CardTitle>
          <CardDescription>For the website and the phone app.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-6 break-words">
          <Section title="Who we are">
            <p>Developer: {DEVELOPER_NAME}</p>
            <p>
              Contact:{" "}
              <a className={LINK} href={`mailto:${CONTACT_EMAIL}`}>
                {CONTACT_EMAIL}
              </a>
            </p>
          </Section>

          <Section title="What we collect, and why">
            <List>
              <li>
                Your account: email address, password and an account number, so
                you can sign in. If you sign in with Google or Apple, we also
                get the name and picture they pass on.
              </li>
              <li>
                Your words, with their readings, meanings, tips, sentences and
                categories, so you can see and study them.
              </li>
              <li>
                Your study history: kanji cards, grades, review times and when
                each card is due, so we can schedule your reviews.
              </li>
              <li>
                Files you import: our server reads the words from the file and
                does not keep the file.
              </li>
              <li>
                Crash reports from the app, only if you allow it, so we can fix
                crashes: what kind of error it was and where in the app, the
                app’s version, and the phone’s model and system version. A report
                of a crash in the phone’s own code also holds a random number
                that marks this installation (not your account), the system’s
                error message and facts about the phone, such as its language,
                time zone, memory, storage, battery and screen size, and the
                app’s permissions. We never put your words, searches or email
                address in them.
              </li>
              <li>
                Technical details, such as your IP address, which the services
                that run the website and server, or receive crash reports, may
                record.
              </li>
            </List>
            <p>There are no ads and no tracking.</p>
          </Section>

          <Section title="On your device">
            <p>
              The website uses a cookie to keep you signed in, and keeps your
              study settings in your browser. The app keeps your words and study
              history on your phone and syncs them with your account.
            </p>
            <p>
              You can use the app’s dictionary without an account. Searches in
              the app stay on your phone.
            </p>
          </Section>

          <Section title="Who handles your data">
            <List>
              <li>Supabase stores accounts, words and study history.</li>
              <li>Vercel runs the website and the server.</li>
              <li>Sentry receives crash reports.</li>
              <li>
                Our email provider sends sign-up and password reset emails.
              </li>
              <li>Google and Apple sign you in, if you choose them.</li>
            </List>
            <p>Each of them protects your data as well as we do.</p>
            <p>
              The website’s dictionary and the kanji cards also use Jisho,
              Jotoba and kanjiapi.dev. What you type into the website’s
              dictionary search goes to Jisho, and can go to Jotoba too. A word
              you open there goes to Jotoba, and sometimes Jisho, for example
              sentences.
            </p>
            <p>
              kanjiapi.dev gets the kanji in words you open there, and in your
              own words and kanji cards. Our server sends all of this without
              your name, email address or account number.
            </p>
          </Section>

          <Section title="How we protect it">
            <p>
              Data sent between your device, our server and our database is
              encrypted (HTTPS). Passwords are stored only as a scrambled code
              (a hash). The database’s own rules let a signed-in account read
              and change only its own words and study history.
            </p>
          </Section>

          <Section title="How long we keep it">
            <p>
              We keep your account, words and study history until you delete
              your account.
            </p>
            <p>
              How long data is kept after an account is deleted, backups and
              crash reports included: {DATA_RETENTION}
            </p>
          </Section>

          <Section title="Your choices">
            <List>
              <li>
                Delete your account: in the app, choose “Delete account” in the
                account menu. Without the app, use the{" "}
                <Link className={LINK} href="/delete-account">
                  account deletion page
                </Link>
                . This deletes your words, kanji cards and review history, in
                the app and on the web.
              </li>
              <li>
                Turn crash reports off: use the “Send crash reports” switch in
                the app’s About screen.
              </li>
              <li>
                Remove the app from your Google account: open{" "}
                <a className={LINK} href="https://myaccount.google.com/linkedapps">
                  the linked apps page
                </a>{" "}
                of your Google Account, choose “Sign in with Google”, select{" "}
                {APP_NAME}, then “See details”, “Stop using Sign in with Google”
                and “Confirm”.
              </li>
              <li>
                Remove the app from your Apple account: on an iPhone, open
                Settings, tap your name, then “Sign in with Apple”, choose{" "}
                {APP_NAME} and tap “Delete”.
              </li>
            </List>
          </Section>

          <p className="text-center text-muted-foreground">
            <Link className={LINK} href="/support">
              Support
            </Link>
          </p>
        </CardContent>
      </Card>
    </main>
  );
}
