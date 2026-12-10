import { ccc } from "@ckb-ccc/core";
import type { Hex } from "./config.js";
import type { AutopayNetwork, VaultDeploymentScript } from "./types.js";

/**
 * Immutable Pudge Testnet deployment of `autopay-vault-lock` (`deployment/scripts.json`).
 * Deployed without `--type-id` (`output[0].type === null`, `hashType: "data2"`, `depType: "code"`).
 */
export const TESTNET_VAULT_DEPLOYMENT: VaultDeploymentScript = {
  codeHash: "0xdb1bfe434659ef18b6d923d83b33e6fb59e29b7453403113664fe229b1c4511e",
  hashType: "data2",
  cellDep: ccc.CellDep.from({
    outPoint: {
      txHash: "0xab0f1d378a29a2206c6ec4742f12a588f42d7998426b404c7a2204d5c240813b",
      index: 0,
    },
    depType: "code",
  }),
};

interface RawCellDepWrapper {
  cellDep?: {
    outPoint: { txHash: string; index: number | string };
    depType: string;
  };
  outPoint?: { txHash: string; index: number | string };
  depType?: string;
}

interface RawDeploymentEntry {
  codeHash: string;
  hashType: string;
  cellDeps: RawCellDepWrapper[];
}

export type RawScriptsRegistry = Partial<
  Record<AutopayNetwork, Record<string, RawDeploymentEntry>>
>;

const EMBEDDED_SCRIPTS_REGISTRY: RawScriptsRegistry = {
  devnet: {},
  testnet: {
    "autopay-vault-lock": {
      codeHash: TESTNET_VAULT_DEPLOYMENT.codeHash,
      hashType: TESTNET_VAULT_DEPLOYMENT.hashType,
      cellDeps: [
        {
          cellDep: {
            outPoint: {
              txHash: TESTNET_VAULT_DEPLOYMENT.cellDep.outPoint.txHash,
              index: Number(TESTNET_VAULT_DEPLOYMENT.cellDep.outPoint.index),
            },
            depType: TESTNET_VAULT_DEPLOYMENT.cellDep.depType,
          },
        },
      ],
    },
  },
  mainnet: {},
};

/** Parse a `VaultDeploymentScript` from a parsed `scripts.json` object. */
export function parseDeploymentScript(
  registry: RawScriptsRegistry,
  network: AutopayNetwork,
  scriptName = "autopay-vault-lock",
): VaultDeploymentScript {
  const networkMap = registry[network];
  const entry = networkMap?.[scriptName];
  if (!entry) {
    throw new Error(
      `Script "${scriptName}" not found for network "${network}" in deployment scripts.json`,
    );
  }
  const firstDep = entry.cellDeps?.[0];
  const rawDep = firstDep?.cellDep ?? firstDep;
  if (!rawDep?.outPoint || !rawDep.depType) {
    throw new Error(
      `Script "${scriptName}" on "${network}" is missing a valid cellDep entry`,
    );
  }
  return {
    codeHash: ccc.hexFrom(entry.codeHash) as Hex,
    hashType: ccc.hashTypeFrom(entry.hashType),
    cellDep: ccc.CellDep.from({
      outPoint: {
        txHash: rawDep.outPoint.txHash,
        index: rawDep.outPoint.index,
      },
      depType: rawDep.depType,
    }),
  };
}

/**
 * Load a deployed `autopay-vault-lock` entry from `scriptsJsonPath` (Node.js)
 * or from the built-in testnet deployment registry when `scriptsJsonPath` is omitted.
 */
export function loadDeploymentScript(
  network: AutopayNetwork,
  scriptsJsonPath?: string,
  scriptName = "autopay-vault-lock",
): VaultDeploymentScript {
  if (!scriptsJsonPath) {
    return parseDeploymentScript(EMBEDDED_SCRIPTS_REGISTRY, network, scriptName);
  }
  const getBuiltin = (
    process as unknown as { getBuiltinModule?: (id: string) => unknown }
  ).getBuiltinModule;
  if (typeof getBuiltin !== "function") {
    throw new Error(
      "Reading scriptsJsonPath from disk requires Node.js >= 22.3 (process.getBuiltinModule)",
    );
  }
  const fs = getBuiltin("node:fs") as {
    readFileSync: (path: string, encoding: "utf8") => string;
  };
  const raw = JSON.parse(fs.readFileSync(scriptsJsonPath, "utf8")) as RawScriptsRegistry;
  return parseDeploymentScript(raw, network, scriptName);
}

interface SystemScriptRecord {
  script: {
    codeHash: ccc.HexLike;
    hashType: ccc.HashTypeLike;
    cellDeps: Array<{
      cellDep: ccc.CellDepLike;
      type?: ccc.ScriptLike;
    }>;
  };
}

export interface DevnetSystemScriptsMap {
  secp256k1_blake160_sighash_all: SystemScriptRecord;
  secp256k1_blake160_multisig_all?: SystemScriptRecord;
  anyone_can_pay: SystemScriptRecord;
  omnilock: SystemScriptRecord;
  secp256k1_keccak256_sighash_all: SystemScriptRecord;
  xudt: SystemScriptRecord;
  sudt?: SystemScriptRecord;
  dao?: SystemScriptRecord;
  type_id?: SystemScriptRecord;
}

export type DevnetSystemScriptsInput =
  | DevnetSystemScriptsMap
  | { devnet: DevnetSystemScriptsMap };

function toScriptInfoLike(record: SystemScriptRecord): ccc.ScriptInfoLike {
  return {
    codeHash: record.script.codeHash,
    hashType: record.script.hashType,
    cellDeps: record.script.cellDeps.map((d) => ({
      cellDep: d.cellDep,
      ...(d.type ? { type: d.type } : {}),
    })),
  };
}

/**
 * Create a CCC client targeting a local CKB devnet with all required known scripts registered:
 * - `Secp256k1Blake160`, `Secp256k1Multisig`, `AnyoneCanPay` (required by `SignerCkbPublicKey`),
 * - `OmniLock`, `PWLock` (`secp256k1_keccak256_sighash_all`, required by `SignerEvm.prepareTransaction`),
 * - `XUdt` (and optional `SUdt`, `NervosDao`, `TypeId`).
 */
export function createDevnetClient(
  rpcUrl: string,
  systemScripts: DevnetSystemScriptsInput,
): ccc.ClientPublicTestnet {
  const sys: DevnetSystemScriptsMap =
    "devnet" in systemScripts ? systemScripts.devnet : systemScripts;

  const scripts: Partial<Record<ccc.KnownScript, ccc.ScriptInfoLike>> = {
    [ccc.KnownScript.Secp256k1Blake160]: toScriptInfoLike(
      sys.secp256k1_blake160_sighash_all,
    ),
    [ccc.KnownScript.AnyoneCanPay]: toScriptInfoLike(sys.anyone_can_pay),
    [ccc.KnownScript.OmniLock]: toScriptInfoLike(sys.omnilock),
    [ccc.KnownScript.PWLock]: toScriptInfoLike(sys.secp256k1_keccak256_sighash_all),
    [ccc.KnownScript.XUdt]: toScriptInfoLike(sys.xudt),
  };

  if (sys.secp256k1_blake160_multisig_all) {
    scripts[ccc.KnownScript.Secp256k1Multisig] = toScriptInfoLike(
      sys.secp256k1_blake160_multisig_all,
    );
  }
  if (sys.sudt) {
    scripts[ccc.KnownScript.SUdt] = toScriptInfoLike(sys.sudt);
  }
  if (sys.dao) {
    scripts[ccc.KnownScript.NervosDao] = toScriptInfoLike(sys.dao);
  }
  if (sys.type_id) {
    scripts[ccc.KnownScript.TypeId] = toScriptInfoLike(sys.type_id);
  }

  return new ccc.ClientPublicTestnet({
    url: rpcUrl,
    scripts,
  });
}
