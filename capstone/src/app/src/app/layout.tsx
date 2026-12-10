import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { IBM_Plex_Mono, IBM_Plex_Sans } from "next/font/google";
import "./globals.css";

const sans = IBM_Plex_Sans({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-sans",
  display: "swap",
});
const mono = IBM_Plex_Mono({
  subsets: ["latin"],
  weight: ["400", "500"],
  variable: "--font-mono",
  display: "swap",
});

export const metadata: Metadata = {
  title: "CKB Autopay Vault — Subscriber & Provider Dashboard",
  description:
    "Non-custodial L1 recurring payments on Nervos CKB with HTTP 402 access control (CKB & xUDT)",
};

// "light dark" = follow the system; a pinned theme is applied through data-theme on <html> (see globals.css).
export const viewport: Viewport = { colorScheme: "light dark" };

// Runs before first paint so a pinned theme never flashes the wrong palette. No stored value = follow the system.
// It targets <html> (suppressHydrationWarning) rather than the React-managed <meta>, so hydration never sees a mismatch.
const THEME_INIT = `try{var t=localStorage.getItem("theme");if(t==="light"||t==="dark")document.documentElement.dataset.theme=t}catch(e){}`;

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable}`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
