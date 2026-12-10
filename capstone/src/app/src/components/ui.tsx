"use client";

import { useRef, useState, type ReactNode } from "react";
import { shortHex } from "../lib/format";

const EXPLORER_TX = "https://pudge.explorer.nervos.org/transaction/";
const HEX_32B_RE = /^0x[0-9a-fA-F]{64}$/;

// 24×24 stroke icons (Lucide-style paths) inlined to avoid adding an icon dependency.
const ICONS = {
  sun: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
    </>
  ),
  moon: <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />,
  vault: (
    <>
      <rect x="3" y="3" width="18" height="18" rx="3" />
      <circle cx="12" cy="12" r="3.5" />
      <path d="M12 8.5V5M12 19v-3.5M8.5 12H5M19 12h-3.5" />
    </>
  ),
  wallet: (
    <>
      <path d="M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1" />
      <path d="M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4" />
    </>
  ),
  logout: (
    <>
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
      <path d="m16 17 5-5-5-5M21 12H9" />
    </>
  ),
  copy: (
    <>
      <rect x="8" y="8" width="14" height="14" rx="2" />
      <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
    </>
  ),
  github: (
    <>
      <path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4" />
      <path d="M9 18c-4.51 2-5-2-7-2" />
    </>
  ),
  check: <path d="M20 6 9 17l-5-5" />,
  external: (
    <>
      <path d="M15 3h6v6M10 14 21 3" />
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
    </>
  ),
  refresh: (
    <>
      <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
      <path d="M21 3v5h-5M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16M8 16H3v5" />
    </>
  ),
  plus: <path d="M5 12h14M12 5v14" />,
  withdraw: <path d="M12 17V3M6 11l6 6 6-6M19 21H5" />,
  key: (
    <>
      <circle cx="7.5" cy="15.5" r="4.5" />
      <path d="m10.7 12.3 9.8-9.8M16 7l3 3M14 9l2 2" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 16v-4M12 8h.01" />
    </>
  ),
  alert: (
    <>
      <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />
      <path d="M12 9v4M12 17h.01" />
    </>
  ),
  error: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="m15 9-6 6M9 9l6 6" />
    </>
  ),
  success: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="m9 12 2 2 4-4" />
    </>
  ),
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof ICONS;
export type Tone = "ok" | "warn" | "danger" | "info" | "neutral";

export function Icon({ name, size = 16, className }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg
      className={className}
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {ICONS[name]}
    </svg>
  );
}

export function Spinner() {
  return <span className="spinner" aria-hidden="true" />;
}

export function Badge({ tone = "neutral", children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`badge tone-${tone}`}>{children}</span>;
}

const ALERT_ICON: Record<Tone, IconName> = {
  ok: "success",
  warn: "alert",
  danger: "error",
  info: "info",
  neutral: "info",
};

/** Every alert pairs an icon with text so status is never conveyed by color alone. */
export function Alert({
  tone = "info",
  busy = false,
  children,
}: {
  tone?: Tone;
  busy?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={`alert tone-${tone}`} role={tone === "danger" ? "alert" : "status"}>
      {busy ? <Spinner /> : <Icon name={ALERT_ICON[tone]} size={18} />}
      <div className="alert-body">{children}</div>
    </div>
  );
}

/** Hashes and addresses are shown truncated; this gives access to the full value. */
export function CopyButton({ value, label }: { value: string; label: string }) {
  const [status, setStatus] = useState<"copied" | "failed" | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  async function copy() {
    let next: "copied" | "failed" = "copied";
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      next = "failed"; // clipboard is missing on insecure origins and rejected when permission is denied
    }
    setStatus(next);
    clearTimeout(timer.current); // repeated clicks restart the window instead of stacking timers
    timer.current = setTimeout(() => setStatus(null), 2000);
  }

  // The live region sits beside the button: a button's children are presentational, so a status inside it is not reliably announced.
  return (
    <>
      <button
        type="button"
        className="btn btn-ghost btn-icon btn-sm"
        aria-label={`Copy ${label}`}
        title={`Copy ${label}`}
        onClick={() => void copy()}
      >
        <Icon name={status === "copied" ? "check" : status === "failed" ? "error" : "copy"} />
      </button>
      <span className="sr-only" role="status">
        {status === "copied" ? "Copied" : status === "failed" ? "Copy failed" : ""}
      </span>
    </>
  );
}

// The hash may come from an untrusted API response, so only well-formed tx hashes become links.
export function TxLink({ hash, suffix = "" }: { hash: string; suffix?: string }) {
  if (!HEX_32B_RE.test(hash)) return <span className="mono">{shortHex(hash)}</span>;
  return (
    <a className="mono" href={EXPLORER_TX + hash} target="_blank" rel="noreferrer">
      {shortHex(hash)}
      {suffix} <Icon name="external" size={12} />
      <span className="sr-only"> (opens in explorer)</span>
    </a>
  );
}

/** Outcome of a vault action; the handler that produced it decides the tone. */
export interface ActionNote {
  tone: "info" | "danger";
  text: string;
}

export function ActionMessage({ note }: { note: ActionNote | null }) {
  return note && <Alert tone={note.tone}>{note.text}</Alert>;
}
