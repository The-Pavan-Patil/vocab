import type { Metadata } from "next";

// Here, not in page.tsx: a client component can't export metadata.
export const metadata: Metadata = {
  title: "Delete your account — 日本語 Vocab",
  description: "How to delete your 日本語 Vocab account and everything saved in it.",
};

export default function DeleteAccountLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
