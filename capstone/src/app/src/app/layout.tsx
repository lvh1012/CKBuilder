import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "CKB Autopay Vault — Subscriber & Provider Dashboard",
  description:
    "Non-custodial L1 recurring payments on Nervos CKB with HTTP 402 access control (CKB & xUDT)",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
