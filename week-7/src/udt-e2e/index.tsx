import React, { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { ccc } from "@ckb-ccc/core";
import { cccClient, explorerTxUrl, network } from "./ccc-client";
import {
  getUdtDeployment,
  lockOf,
  mint,
  signerFromPrivateKey,
  transfer,
  udtBalance,
  udtTypeScript,
  waitForCommit,
} from "./lib";

createRoot(document.getElementById("root")!).render(<App />);

// OffCKB devnet account #0 (public, test-only). On testnet paste your own testnet key.
const DEVNET_KEY =
  "0x6109170b275a09ad54877b82f7d9930f88cab5717d484fb4741ae9d1dd078cd6";

type Result = { txHash: string; blockNumber?: bigint; cycles?: bigint; status?: string };

function App() {
  const [privKey, setPrivKey] = useState(network === "devnet" ? DEVNET_KEY : "");
  const [info, setInfo] = useState<ReturnType<typeof getUdtDeployment>>();
  const [deployError, setDeployError] = useState<string>();
  const [address, setAddress] = useState("");
  const [ownerHash, setOwnerHash] = useState<ccc.Hex>();
  const [ckbBalance, setCkbBalance] = useState("");
  const [token, setToken] = useState<{ balance: bigint; cells: number }>();
  const [mintAmount, setMintAmount] = useState("1000");
  const [to, setTo] = useState("");
  const [sendAmount, setSendAmount] = useState("300");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    try {
      setInfo(getUdtDeployment());
    } catch (e) {
      setDeployError((e as Error).message);
    }
  }, []);

  const refresh = useCallback(async () => {
    if (!info || !/^0x[0-9a-fA-F]{64}$/.test(privKey)) return;
    const signer = signerFromPrivateKey(privKey);
    const lock = await lockOf(signer);
    setAddress(await signer.getRecommendedAddress());
    setOwnerHash(lock.hash());
    setCkbBalance(ccc.fixedPointToString(await signer.getBalance()));
    setToken(await udtBalance(signer, lock.hash(), info));
  }, [info, privKey]);

  useEffect(() => {
    refresh().catch((e) => setError(String(e)));
  }, [refresh]);

  const run = async (send: () => Promise<{ txHash: ccc.Hex }>) => {
    setBusy(true);
    setError(undefined);
    setResult(undefined);
    try {
      const { txHash } = await send();
      setResult({ txHash });
      const r = await waitForCommit(cccClient, txHash);
      setResult({ txHash, ...r });
      await refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  if (deployError) {
    return (
      <>
        <h2>simple-udt (Type ID)</h2>
        <p className="warn">{deployError}</p>
      </>
    );
  }

  const type = info && ownerHash ? udtTypeScript(info, ownerHash) : undefined;
  const signer = /^0x[0-9a-fA-F]{64}$/.test(privKey) ? signerFromPrivateKey(privKey) : undefined;

  return (
    <>
      <h2>simple-udt called through its Type ID ({network})</h2>

      <section>
        <h3>1. Deployed Script (deployment/scripts.json)</h3>
        <pre>{JSON.stringify(info, null, 2)}</pre>
        <p>
          <code>codeHash</code> is the hash of the Type ID Type Script of the code cell, with{" "}
          <code>hashType: type</code>. It stays the same when the Script is upgraded; only the code
          cell's OutPoint (in <code>cellDeps</code>) changes.
        </p>
      </section>

      <section>
        <h3>2. Account</h3>
        <label>Private key{network === "testnet" ? " (testnet only, never a mainnet key)" : ""}</label>
        {/* password field on testnet, so the key does not end up in a screenshot */}
        <input
          type={network === "devnet" ? "text" : "password"}
          value={privKey}
          onChange={(e) => setPrivKey(e.target.value.trim())}
          placeholder="0x…"
        />
        <ul>
          <li>Address: <code>{address}</code></li>
          <li>CKB balance: {ckbBalance}</li>
          <li>Owner lock hash (= token args): <code>{ownerHash}</code></li>
          <li>Token Type Script hash: <code>{type?.hash()}</code></li>
          <li>Token balance (owner = this account): <b>{token ? `${token.balance}` : "-"}</b> in {token?.cells ?? 0} cell(s)</li>
        </ul>
      </section>

      <section>
        <h3>3. Mint (owner mode)</h3>
        <input type="number" value={mintAmount} onChange={(e) => setMintAmount(e.target.value)} />
        <button
          disabled={busy || !signer || !info || !(+mintAmount > 0)}
          onClick={() => run(() => mint(signer!, BigInt(mintAmount), info))}
        >
          Mint
        </button>
      </section>

      <section>
        <h3>4. Transfer</h3>
        <p>
          The signer is the token owner here, so the Script runs in owner mode on the transfer too;
          normal mode (<code>sum(in) &gt;= sum(out)</code>) applies to holders other than the owner.
        </p>
        <label>To address</label>
        <input value={to} onChange={(e) => setTo(e.target.value.trim())} placeholder="ckt1…" />
        <input type="number" value={sendAmount} onChange={(e) => setSendAmount(e.target.value)} />
        <button
          disabled={busy || !signer || !info || !ownerHash || !to || !(+sendAmount > 0)}
          onClick={() => run(() => transfer(signer!, ownerHash!, to, BigInt(sendAmount), info))}
        >
          Transfer
        </button>
      </section>

      {busy && <p>Sending and waiting for the transaction to be committed…</p>}
      {result && (
        <section>
          <h3>Last transaction</h3>
          <ul>
            <li>Tx hash: <code>{result.txHash}</code></li>
            <li>
              {network === "devnet" ? "Explorer: none for devnet" : (
                <a href={explorerTxUrl(network, result.txHash)} target="_blank" rel="noreferrer">Open on the Explorer</a>
              )}
            </li>
            <li>Status: {result.status ?? "sent, waiting…"}{result.blockNumber != null && ` in block ${result.blockNumber}`}</li>
            <li>Cycles: {result.cycles != null ? `${result.cycles} (${ccc.numToHex(result.cycles)})` : "-"}</li>
          </ul>
        </section>
      )}
      {error && <pre className="warn">{error}</pre>}
    </>
  );
}
