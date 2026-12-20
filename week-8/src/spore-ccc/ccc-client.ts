import { ccc, CellDepInfoLike, KnownScript, Script } from "@ckb-ccc/core";
import {
  SCRIPTS_CLUSTER_TESTNET,
  SCRIPTS_SPORE_TESTNET,
} from "@ckb-ccc/spore/advanced";
import { SporeScriptInfoLike, SporeVersion } from "@ckb-ccc/spore";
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
  // CCC's capacity filters look up the Nervos DAO script to skip DAO cells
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
 * The Spore build the official tutorial (`@spore-sdk/core` 0.2.0-beta.3, tag `preview`)
 * mints on testnet. It is NOT the V2 that CCC's registry lists (`0x685a6021…`), so CCC's
 * `findSpore` does not see these cells unless this entry is passed in `scripts`.
 */
export const SPORE_V2_PREVIEW_TESTNET: SporeScriptInfoLike = {
  codeHash:
    "0x5e063b4c0e7abeaa6a428df3b693521a3050934cf3b0ae97a800d1bc31449398",
  hashType: "data1",
  cellDeps: [
    {
      cellDep: {
        outPoint: {
          txHash:
            "0x06995b9fc19461a2bf9933e57b69af47a20bf0a5bc6c0ffcb85567a2c733f0a1",
          index: 0,
        },
        depType: "code",
      },
    },
  ],
  cobuild: true,
};

/**
 * CCC picks Spore/Cluster deployments from a registry keyed by the address prefix, and a
 * devnet client has the testnet prefix `ckt`. For devnet only, overwrite the V2 entries of the
 * (shallow-frozen) testnet registry in place with OffCKB's deployment, so that the default
 * calls (createSpore with a cluster, findSpore, meltSpore, ...) resolve on devnet as well.
 */
function patchSporeRegistryForDevnet() {
  const spore = SCRIPTS_SPORE_TESTNET[SporeVersion.V2]!;
  const cluster = SCRIPTS_CLUSTER_TESTNET[SporeVersion.V2]!;
  Object.assign(spore, devnet.spore.script);
  Object.assign(cluster, devnet.spore_cluster.script);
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
  patchSporeRegistryForDevnet();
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
