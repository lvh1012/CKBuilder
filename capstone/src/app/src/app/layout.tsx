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

// "light dark" = follow the system; the Topbar toggle swaps it for a pinned "light" / "dark".
export const viewport: Viewport = { colorScheme: "light dark" };

// Runs before first paint so a pinned theme never flashes the wrong palette. No stored value = follow the system.
const THEME_INIT = `try{var t=localStorage.getItem("theme");if(t)document.querySelector('meta[name="color-scheme"]').content=t}catch(e){}`;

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
