import http from "node:http";
import { ccc } from "@ckb-ccc/core";
import {
  TESTNET_VAULT_DEPLOYMENT,
  encodePeriodSince,
  encodeVaultConfig,
} from "../../dist/index.js";

export const SHANNONS = 100_000_000n;

export const TEST_PRIVKEYS = {
  owner: "0x1111111111111111111111111111111111111111111111111111111111111111",
  provider: "0x2222222222222222222222222222222222222222222222222222222222222222",
  fee: "0x3333333333333333333333333333333333333333333333333333333333333333",
  closer: "0x4444444444444444444444444444444444444444444444444444444444444444",
  otherOwner: "0x5555555555555555555555555555555555555555555555555555555555555555",
};

export function makeTxHash(n) {
  return `0x${n.toString(16).padStart(64, "0")}`;
}

export function scriptToRpc(script) {
  if (!script) return null;
  const s = ccc.Script.from(script);
  return {
    code_hash: s.codeHash,
    hash_type: s.hashType,
    args: s.args,
  };
}

function scriptByteLen(script) {
  if (!script) return 0;
  const s = ccc.Script.from(script);
  // Molecule Script table length (32 + 1 + args.length + header overhead) > 0;
  // for CKB indexer script_len_range: absent script has length 0, present script >= 33.
  return 32 + 1 + ccc.bytesFrom(s.args).length;
}

function matchesScript(candidate, query, mode = "prefix") {
  if (!candidate) return false;
  const c = ccc.Script.from(candidate);
  const qCodeHash = query.code_hash.toLowerCase();
  const qHashType = query.hash_type;
  const qArgs = (query.args ?? "0x").toLowerCase();
  if (c.codeHash.toLowerCase() !== qCodeHash || c.hashType !== qHashType) {
    return false;
  }
  const cArgs = c.args.toLowerCase();
  if (mode === "exact") {
    return cArgs === qArgs;
  }
  if (mode === "partial") {
    return cArgs.slice(2).includes(qArgs.slice(2));
  }
  // prefix
  return cArgs.startsWith(qArgs);
}

function inRange(val, range) {
  if (!range) return true;
  const min = BigInt(range[0]);
  const max = BigInt(range[1]);
  return val >= min && val < max;
}

function matchesOutputData(dataHex, targetHex, mode = "prefix") {
  const d = dataHex.toLowerCase();
  const t = targetHex.toLowerCase();
  if (mode === "exact") return d === t;
  if (mode === "partial") return d.slice(2).includes(t.slice(2));
  return d.startsWith(t);
}

export function txToRpc(tx) {
  const t = ccc.Transaction.from(tx);
  return {
    version: ccc.numToHex(t.version),
    cell_deps: t.cellDeps.map((d) => ({
      out_point: {
        tx_hash: d.outPoint.txHash,
        index: ccc.numToHex(d.outPoint.index),
      },
      dep_type: d.depType === "depGroup" ? "dep_group" : "code",
    })),
    header_deps: t.headerDeps,
    inputs: t.inputs.map((inp) => ({
      previous_output: {
        tx_hash: inp.previousOutput.txHash,
        index: ccc.numToHex(inp.previousOutput.index),
      },
      since: ccc.numToHex(inp.since),
    })),
    outputs: t.outputs.map((o) => ({
      capacity: ccc.numToHex(o.capacity),
      lock: scriptToRpc(o.lock),
      type: o.type ? scriptToRpc(o.type) : null,
    })),
    outputs_data: t.outputsData,
    witnesses: t.witnesses,
  };
}

/**
 * In-memory CKB node + indexer JSON-RPC simulator faithful to CKB RPC specs.
 */
export class MockCkbChain {
  constructor() {
    /** @type {Array<{ cell: ccc.Cell, blockNumber: bigint, txIndex: bigint }>} */
    this.cells = [];
    /** @type {Map<string, { tx: ccc.Transaction, status: string, blockNumber?: bigint, blockHash?: string, reason?: string, txIndex?: bigint }>} */
    this.transactions = new Map();
    /** @type {Array<{ method: string, params: unknown[] }>} */
    this.rpcCalls = [];
    /** @type {Array<ccc.Transaction>} */
    this.sentTransactions = [];
    this.tipBlockNumber = 1000n;
    this.indexerTipBlockNumber = 1000n;
    this.indexerTipBlockHash = makeTxHash(0xbeef);
    this.nextOutPointSeq = 1;
    /** Optional custom override hooks per RPC method. */
    this.rpcOverrides = new Map();
  }

  addCell({
    capacity,
    lock,
    type = undefined,
    outputData = "0x",
    txHash = undefined,
    index = 0n,
    blockNumber = 500n,
    txIndex = 0n,
  }) {
    const resolvedTxHash = txHash ?? makeTxHash(this.nextOutPointSeq++);
    const cell = ccc.Cell.from({
      outPoint: { txHash: resolvedTxHash, index },
      cellOutput: {
        capacity,
        lock,
        ...(type ? { type } : {}),
      },
      outputData,
    });
    this.cells.push({
      cell,
      blockNumber: BigInt(blockNumber),
      txIndex: BigInt(txIndex),
    });
    return cell;
  }

  addTransaction(
    txLike,
    {
      txHash = undefined,
      status = "committed",
      blockNumber = 500n,
      blockHash = makeTxHash(0xcafe),
      reason = undefined,
      txIndex = 0n,
    } = {},
  ) {
    const tx = ccc.Transaction.from(txLike);
    const hash = (txHash ?? tx.hash()).toLowerCase();
    this.transactions.set(hash, {
      tx,
      status,
      blockNumber: blockNumber !== undefined ? BigInt(blockNumber) : undefined,
      blockHash,
      reason,
      txIndex: BigInt(txIndex),
    });
    return { tx, txHash: hash };
  }

  async handleRpc(method, params = []) {
    this.rpcCalls.push({ method, params });

    const override = this.rpcOverrides.get(method);
    if (override) {
      return await override(params);
    }

    switch (method) {
      case "get_tip_block_number":
        return ccc.numToHex(this.tipBlockNumber);

      case "get_indexer_tip":
        return {
          block_number: ccc.numToHex(this.indexerTipBlockNumber),
          block_hash: this.indexerTipBlockHash,
        };

      case "get_fee_rate_statistics":
        return { mean: "0x7d0", median: "0x7d0" };

      case "get_live_cell": {
        const [outPoint, withData] = params;
        const txHash = outPoint.tx_hash.toLowerCase();
        const index = BigInt(outPoint.index);
        const found = this.cells.find(
          (r) =>
            r.cell.outPoint.txHash.toLowerCase() === txHash &&
            r.cell.outPoint.index === index,
        );
        if (!found) {
          return { status: "unknown", cell: null };
        }
        return {
          status: "live",
          cell: {
            output: {
              capacity: ccc.numToHex(found.cell.cellOutput.capacity),
              lock: scriptToRpc(found.cell.cellOutput.lock),
              type: found.cell.cellOutput.type
                ? scriptToRpc(found.cell.cellOutput.type)
                : null,
            },
            data: withData
              ? {
                  content: found.cell.outputData,
                  hash: ccc.hashCkb(found.cell.outputData),
                }
              : null,
          },
        };
      }

      case "get_cells": {
        const [searchKey, order = "asc", limitHex = "0x64", cursor] = params;
        const limit = Number(BigInt(limitHex));
        const mode = searchKey.script_search_mode ?? "prefix";
        const isLock = searchKey.script_type === "lock";
        const filter = searchKey.filter;

        let matched = this.cells.filter((rec) => {
          const primary = isLock
            ? rec.cell.cellOutput.lock
            : rec.cell.cellOutput.type;
          if (!matchesScript(primary, searchKey.script, mode)) {
            return false;
          }
          if (filter) {
            const secondary = isLock
              ? rec.cell.cellOutput.type
              : rec.cell.cellOutput.lock;
            if (filter.script && !matchesScript(secondary, filter.script, "prefix")) {
              return false;
            }
            if (
              filter.script_len_range &&
              !inRange(BigInt(scriptByteLen(secondary)), filter.script_len_range)
            ) {
              return false;
            }
            const dataLen = BigInt(ccc.bytesFrom(rec.cell.outputData).length);
            if (
              filter.output_data_len_range &&
              !inRange(dataLen, filter.output_data_len_range)
            ) {
              return false;
            }
            if (
              filter.output_data !== undefined &&
              !matchesOutputData(
                rec.cell.outputData,
                filter.output_data,
                filter.output_data_filter_mode ?? "prefix",
              )
            ) {
              return false;
            }
            if (
              filter.output_capacity_range &&
              !inRange(rec.cell.cellOutput.capacity, filter.output_capacity_range)
            ) {
              return false;
            }
            if (
              filter.block_range &&
              !inRange(rec.blockNumber, filter.block_range)
            ) {
              return false;
            }
          }
          return true;
        });

        matched = matched.slice().sort((a, b) => {
          const cmp =
            a.blockNumber !== b.blockNumber
              ? a.blockNumber < b.blockNumber
                ? -1
                : 1
              : a.txIndex < b.txIndex
                ? -1
                : a.txIndex > b.txIndex
                  ? 1
                  : 0;
          return order === "desc" ? -cmp : cmp;
        });

        const offset = cursor && cursor !== "0x" ? Number(BigInt(cursor)) : 0;
        const slice = matched.slice(offset, offset + limit);
        const nextOffset = offset + slice.length;
        const lastCursor =
          nextOffset < matched.length ? ccc.numToHex(BigInt(nextOffset)) : "0x";

        return {
          objects: slice.map((rec) => ({
            output: {
              capacity: ccc.numToHex(rec.cell.cellOutput.capacity),
              lock: scriptToRpc(rec.cell.cellOutput.lock),
              type: rec.cell.cellOutput.type
                ? scriptToRpc(rec.cell.cellOutput.type)
                : null,
            },
            output_data: searchKey.with_data === false ? null : rec.cell.outputData,
            out_point: {
              tx_hash: rec.cell.outPoint.txHash,
              index: ccc.numToHex(rec.cell.outPoint.index),
            },
            block_number: ccc.numToHex(rec.blockNumber),
            tx_index: ccc.numToHex(rec.txIndex),
          })),
          last_cursor: lastCursor,
        };
      }

      case "get_transactions": {
        const [searchKey, order = "asc", limitHex = "0x64", cursor] = params;
        const limit = Number(BigInt(limitHex));
        const mode = searchKey.script_search_mode ?? "prefix";
        const isLock = searchKey.script_type === "lock";

        const matched = [];
        for (const [txHash, rec] of this.transactions.entries()) {
          const hitCells = [];
          rec.tx.outputs.forEach((out, idx) => {
            const s = isLock ? out.lock : out.type;
            if (matchesScript(s, searchKey.script, mode)) {
              hitCells.push(["output", ccc.numToHex(BigInt(idx))]);
            }
          });
          if (hitCells.length > 0) {
            matched.push({
              tx_hash: txHash,
              block_number: ccc.numToHex(rec.blockNumber ?? 0n),
              tx_index: ccc.numToHex(rec.txIndex ?? 0n),
              cells: hitCells,
            });
          }
        }

        matched.sort((a, b) => {
          const ab = BigInt(a.block_number);
          const bb = BigInt(b.block_number);
          const cmp = ab < bb ? -1 : ab > bb ? 1 : 0;
          return order === "desc" ? -cmp : cmp;
        });

        const offset = cursor && cursor !== "0x" ? Number(BigInt(cursor)) : 0;
        const slice = matched.slice(offset, offset + limit);
        const nextOffset = offset + slice.length;
        const lastCursor =
          nextOffset < matched.length ? ccc.numToHex(BigInt(nextOffset)) : "0x";

        return {
          objects: slice,
          last_cursor: lastCursor,
        };
      }

      case "get_transaction": {
        const [txHash] = params;
        const rec = this.transactions.get(txHash.toLowerCase());
        if (!rec) {
          return {
            transaction: null,
            tx_status: { status: "unknown", block_hash: null, reason: null },
          };
        }
        return {
          transaction: {
            ...txToRpc(rec.tx),
            hash: txHash.toLowerCase(),
          },
          tx_status: {
            status: rec.status,
            block_hash: rec.blockHash ?? null,
            block_number:
              rec.blockNumber !== undefined ? ccc.numToHex(rec.blockNumber) : null,
            reason: rec.reason ?? null,
          },
        };
      }

      case "send_transaction": {
        const [rawTx] = params;
        const parsed = ccc.Transaction.from({
          version: rawTx.version,
          cellDeps: rawTx.cell_deps.map((d) => ({
            outPoint: { txHash: d.out_point.tx_hash, index: d.out_point.index },
            depType: d.dep_type === "dep_group" ? "depGroup" : "code",
          })),
          headerDeps: rawTx.header_deps,
          inputs: rawTx.inputs.map((inp) => ({
            previousOutput: {
              txHash: inp.previous_output.tx_hash,
              index: inp.previous_output.index,
            },
            since: inp.since,
          })),
          outputs: rawTx.outputs.map((o) => ({
            capacity: o.capacity,
            lock: {
              codeHash: o.lock.code_hash,
              hashType: o.lock.hash_type,
              args: o.lock.args,
            },
            ...(o.type
              ? {
                  type: {
                    codeHash: o.type.code_hash,
                    hashType: o.type.hash_type,
                    args: o.type.args,
                  },
                }
              : {}),
          })),
          outputsData: rawTx.outputs_data,
          witnesses: rawTx.witnesses,
        });
        this.sentTransactions.push(parsed);
        return parsed.hash();
      }

      default:
        throw new Error(`MockCkbChain: unhandled RPC method "${method}"`);
    }
  }
}

/**
 * CCC ClientPublicTestnet subclass wired to MockCkbChain via `requestor.request`.
 * Uses real Pudge Testnet known scripts (Secp256k1, OmniLock, ACP, PWLock, XUdt) with zero network I/O.
 */
export class MockCkbClient extends ccc.ClientPublicTestnet {
  constructor(chain = new MockCkbChain()) {
    super({ url: "http://127.0.0.1:0" });
    this.chain = chain;
    this.requestor.transport = {
      request: async (payload) => {
        try {
          const result = await this.chain.handleRpc(payload.method, payload.params ?? []);
          return {
            jsonrpc: "2.0",
            id: payload.id,
            result,
          };
        } catch (err) {
          return {
            jsonrpc: "2.0",
            id: payload.id,
            error: {
              code: -32000,
              message: err instanceof Error ? err.message : String(err),
            },
          };
        }
      },
    };
  }
}

/**
 * Real ccc.SignerEvm subclass exposing all 3 EVM locks (OmniLock 0x12, OmniLock 0x01, PWLock)
 * without requiring a browser wallet.
 */
export class MockEvmSigner extends ccc.SignerEvm {
  constructor(client, evmAddress = "0x1234567890abcdef1234567890abcdef12345678") {
    super(client);
    this._evmAddress = evmAddress;
  }

  async getEvmAccount() {
    return this._evmAddress;
  }

  async connect() {}

  async isConnected() {
    return true;
  }

  async signMessageRaw() {
    return "0x" + "ab".repeat(65);
  }
}

/**
 * Create a realistic xUDT Script with unique 36-byte args.
 */
export async function makeXudtType(client, fillByte) {
  const issuerHash = `0x${fillByte.toString(16).padStart(2, "0").repeat(32)}`;
  return ccc.Script.fromKnownScript(client, ccc.KnownScript.XUdt, `${issuerHash}00000000`);
}

/**
 * Create a VaultOffer targeting TESTNET_VAULT_DEPLOYMENT.
 */
export function makeOffer({
  offerId = "offer-pro-monthly",
  providerLock,
  tokenType = null,
  amount,
  periodBlocks = 100n,
}) {
  return {
    offerId,
    providerLock,
    tokenType,
    amount,
    periodBlocks,
    vaultCodeCellDep: TESTNET_VAULT_DEPLOYMENT.cellDep,
    vaultCodeHash: TESTNET_VAULT_DEPLOYMENT.codeHash,
    vaultHashType: TESTNET_VAULT_DEPLOYMENT.hashType,
  };
}

/**
 * Create a Vault lock script directly from providerLock, ownerLock, amount, periodBlocks.
 */
export function makeVaultLock({ providerLock, ownerLock, amount, periodBlocks = 100n }) {
  const args = encodeVaultConfig({
    providerLockHash: ccc.Script.from(providerLock).hash(),
    ownerLockHash: ccc.Script.from(ownerLock).hash(),
    amount,
    periodSince: encodePeriodSince(periodBlocks),
  });
  return ccc.Script.from({
    codeHash: TESTNET_VAULT_DEPLOYMENT.codeHash,
    hashType: TESTNET_VAULT_DEPLOYMENT.hashType,
    args,
  });
}

/**
 * Start a local HTTP JSON-RPC server backed by MockCkbChain (for rescue-cli tests).
 */
export async function startMockRpcServer(chain) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const handleOne = async (rpcReq) => {
        try {
          const result = await chain.handleRpc(rpcReq.method, rpcReq.params ?? []);
          return { jsonrpc: "2.0", id: rpcReq.id ?? 1, result };
        } catch (err) {
          return {
            jsonrpc: "2.0",
            id: rpcReq.id ?? 1,
            error: {
              code: -32000,
              message: err instanceof Error ? err.message : String(err),
            },
          };
        }
      };

      const payload = Array.isArray(body)
        ? await Promise.all(body.map(handleOne))
        : await handleOne(body);

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    } catch (err) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: String(err) },
        }),
      );
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}`;
  return {
    url,
    close: () => new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}
