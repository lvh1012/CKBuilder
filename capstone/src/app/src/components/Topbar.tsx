import { useEffect } from "react";
import { Icon } from "./ui";

export type Tab = "subscriber" | "provider";

const DOCS_URL = "https://github.com/lvh1012/CKBuilder/blob/main/capstone/src/README.md";

// `storage` only fires in the *other* tabs, so this mirrors a change made elsewhere. key === null means storage.clear().
function syncTheme(e: StorageEvent) {
  if (e.key !== null && e.key !== "theme") return;
  if (e.newValue === "light" || e.newValue === "dark") document.documentElement.dataset.theme = e.newValue;
  else delete document.documentElement.dataset.theme;
}

// Switches to the opposite of the scheme currently rendered. A choice equal to the system preference is
// stored as "no override" so the page keeps following the OS (e.g. automatic day/night switching).
function toggleTheme() {
  const root = document.documentElement;
  const system = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  const current = root.dataset.theme ?? system;
  const next = current === "dark" ? "light" : "dark";
  const override = next === system ? null : next;

  if (override) root.dataset.theme = override;
  else delete root.dataset.theme;
  try {
    if (override) localStorage.setItem("theme", override);
    else localStorage.removeItem("theme");
  } catch {
    // Storage blocked (private mode): the choice still applies for this session.
  }
}

interface TopbarProps {
  tab: Tab;
  onTabChange: (tab: Tab) => void;
  connected: boolean;
  walletName?: string;
  onConnect: () => void;
  onDisconnect: () => void;
}

export function Topbar({ tab, onTabChange, connected, walletName, onConnect, onDisconnect }: TopbarProps) {
  useEffect(() => {
    addEventListener("storage", syncTheme);
    return () => removeEventListener("storage", syncTheme);
  }, []);

  return (
    <header className="topbar">
      <div className="topbar-inner">
        <div className="brand">
          <span className="brand-mark">
            <Icon name="vault" size={22} />
          </span>
          <div>
            <span className="brand-name">Autopay Vault</span>
            <span className="brand-sub">Nervos CKB · Pudge Testnet</span>
          </div>
        </div>

        <div className="segmented" role="group" aria-label="Dashboard view">
          <button
            type="button"
            aria-pressed={tab === "subscriber"}
            onClick={() => onTabChange("subscriber")}
          >
            Subscriber
          </button>
          <button
            type="button"
            aria-pressed={tab === "provider"}
            onClick={() => onTabChange("provider")}
          >
            Provider
          </button>
        </div>

        <div className="topbar-actions">
          <a
            className="btn btn-ghost btn-icon"
            href={DOCS_URL}
            target="_blank"
            rel="noreferrer"
            title="Documentation on GitHub"
          >
            <Icon name="github" size={18} />
            <span className="sr-only">Documentation on GitHub (opens in a new tab)</span>
          </a>
          <button
            type="button"
            className="btn btn-ghost btn-icon theme-toggle"
            onClick={toggleTheme}
          >
            <Icon name="sun" size={18} className="i-sun" />
            <span className="i-sun sr-only">Switch to light theme</span>
            <Icon name="moon" size={18} className="i-moon" />
            <span className="i-moon sr-only">Switch to dark theme</span>
          </button>
          {connected ? (
            <>
              <span className="wallet-pill">
                <span className="dot" aria-hidden="true" />
                <span className="wallet-name">{walletName ?? "Connected"}</span>
              </span>
              <button
                type="button"
                className="btn btn-ghost btn-icon"
                aria-label="Disconnect wallet"
                title="Disconnect wallet"
                onClick={onDisconnect}
              >
                <Icon name="logout" size={18} />
              </button>
            </>
          ) : (
            <button type="button" className="btn btn-primary" onClick={onConnect}>
              <Icon name="wallet" size={18} />
              Connect wallet
            </button>
          )}
        </div>
      </div>
    </header>
  );
}
