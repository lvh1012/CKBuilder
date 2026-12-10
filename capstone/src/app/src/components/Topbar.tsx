import { Icon } from "./ui";

export type Tab = "subscriber" | "provider";

// Switches to the opposite of the scheme currently rendered. A choice equal to the system preference is
// stored as "no override" so the page keeps following the OS (e.g. automatic day/night switching).
function toggleTheme() {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (!meta) return;
  const system = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  const current = meta.content === "light" || meta.content === "dark" ? meta.content : system;
  const next = current === "dark" ? "light" : "dark";
  const override = next === system ? null : next;

  meta.content = override ?? "light dark";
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
          <button
            type="button"
            className="btn btn-ghost btn-icon theme-toggle"
            aria-label="Toggle light / dark theme"
            title="Toggle light / dark theme"
            onClick={toggleTheme}
          >
            <Icon name="sun" size={18} className="i-sun" />
            <Icon name="moon" size={18} className="i-moon" />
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
