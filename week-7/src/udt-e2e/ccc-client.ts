import { ccc, CellDepInfoLike, KnownScript, Script } from "@ckb-ccc/core";
import systemScripts from "./system-scripts.json";

export type Network = "devnet" | "testnet" | "mainnet";

export type ScriptInfo = Pick<Script, "codeHash" | "hashType"> & {
  cellDeps: CellDepInfoLike[];
};

// OffCKB's devnet has fixed genesis cells, so these dep outpoints are the same on every
// `offckb node`. Regenerate with `offckb system-scripts --network devnet --export-style ccc`.
const devnet = systemScripts.devnet;
export const DEVNET_SCRIPTS: Record<string, ScriptInfo> = {
  [KnownScript.Secp256k1Blake160]: devnet.secp256k1_blake160_sighash_all
    .script as ScriptInfo,
  [KnownScript.Secp256k1Multisig]: devnet.secp256k1_blake160_multisig_all
    .script as ScriptInfo,
  // CCC signers list an AnyoneCanPay address next to the secp256k1 one, so it must resolve too
  [KnownScript.AnyoneCanPay]: devnet.anyone_can_pay.script as ScriptInfo,
  [KnownScript.NervosDao]: devnet.dao.script as ScriptInfo,
  [KnownScript.TypeId]: devnet.type_id.script as ScriptInfo,
};

export function readEnvNetwork(
  value: string | undefined = process.env.NETWORK,
): Network {
  if (!value) return "devnet";
  if (!["devnet", "testnet", "mainnet"].includes(value)) {
    throw new Error(
      `Unsupported NETWORK "${value}". Use devnet, testnet or mainnet.`,
    );
  }
  return value as Network;
}

/**
 * RPC override: `CKB_RPC_URL`. Defaults: devnet = the OffCKB RPC proxy (28114, it records
 * failed transactions for `offckb debug`), testnet = CCC's default public node.
 */
export function buildCccClient(
  network: Network,
  rpcUrl: string | undefined = process.env.CKB_RPC_URL,
): ccc.Client {
  if (network === "mainnet") {
    return new ccc.ClientPublicMainnet(rpcUrl ? { url: rpcUrl } : undefined);
  }
  if (network === "testnet") {
    return new ccc.ClientPublicTestnet(rpcUrl ? { url: rpcUrl } : undefined);
  }
  return new ccc.ClientPublicTestnet({
    url: rpcUrl ?? "http://127.0.0.1:28114",
    scripts: DEVNET_SCRIPTS as any,
  });
}

export const network: Network = readEnvNetwork();
export const cccClient = buildCccClient(network);

export function explorerTxUrl(net: Network, txHash: string): string {
  if (net === "testnet") return `https://pudge.explorer.nervos.org/transaction/${txHash}`;
  if (net === "mainnet") return `https://explorer.nervos.org/transaction/${txHash}`;
  return `(devnet has no public explorer) ${txHash}`;
}
