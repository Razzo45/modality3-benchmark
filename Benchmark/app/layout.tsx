import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { currentPackVersion } from "@/config";
import "./globals.css";

export const metadata: Metadata = { title: "Benchmark", description: "Runs one model through creative tasks and scores the final output." };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="top">
          <Link href="/" className="brand">
            Benchmark
          </Link>
          <span className="muted">task pack {currentPackVersion()} · this machine only</span>
          <nav className="top-links">
            <Link href="/runs">Runs</Link>
            <Link href="/leaderboard">Leaderboard</Link>
            <Link href="/import">Import</Link>
            <Link href="/limits">Rate limits</Link>
            <Link href="/setup">Setup</Link>
          </nav>
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
