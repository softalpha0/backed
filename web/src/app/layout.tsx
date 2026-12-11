import type { Metadata } from "next";
import { Inter, Space_Grotesk } from "next/font/google";
import Link from "next/link";

import "./globals.css";

const heading = Space_Grotesk({ subsets: ["latin"], variable: "--font-heading" });
const body = Inter({ subsets: ["latin"], variable: "--font-body" });

export const metadata: Metadata = {
  title: "Backed",
  description: "Money that unlocks only when the result is real.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${heading.variable} ${body.variable}`}>
      <body>
        <header className="site-header">
          <Link href="/" className="wordmark">
            Backed
          </Link>
          <nav>
            <Link href="/explore">Explore</Link>
            <Link href="/#products">Products</Link>
            <Link href="/#how">How it works</Link>
            <Link href="/app" className="button button-small">
              Open app
            </Link>
          </nav>
        </header>
        {children}
        <footer className="site-footer">
          <span>Backed. Built on Cardano.</span>
          <span>Preprod testnet only. No real funds.</span>
        </footer>
      </body>
    </html>
  );
}
