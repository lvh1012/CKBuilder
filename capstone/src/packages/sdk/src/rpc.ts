import { ccc } from "@ckb-ccc/core";
import type { Hex } from "./config.js";
import { DEFAULT_WAIT_POLL_MS, DEFAULT_WAIT_TIMEOUT_MS } from "./constants.js";
import { TransactionRejectedError } from "./types.js";

interface RequestorLike {
  request: (method: string, params?: unknown[]) => Promise<unknown>;
}

interface ClientWithInternals {
  requestor?: RequestorLike;
  rawRpc?: (method: string, params: unknown[]) => Promise<unknown>;
  url?: string;
}

/**
 * Execute a raw CKB JSON-RPC method against `client`.
 * Supports CCC's `client.requestor.request` (works for both HTTP and WebSocket CCC clients),
 * a mock `client.rawRpc` hook (for unit tests), or direct HTTP `fetch(client.url)`.
 */
export async function rawRpcRequest<T = unknown>(
  client: ccc.Client,
  method: string,
  params: unknown[] = [],
): Promise<T> {
  const internal = client as unknown as ClientWithInternals;

  if (typeof internal.rawRpc === "function") {
    return (await internal.rawRpc(method, params)) as T;
  }

  if (internal.requestor && typeof internal.requestor.request === "function") {
    return (await internal.requestor.request(method, params)) as T;
  }

  if (typeof internal.url === "string" && /^https?:\/\//i.test(internal.url)) {
    const res = await fetch(internal.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params,
      }),
    });
    if (!res.ok) {
      throw new Error(`CKB RPC ${method} HTTP ${res.status}: ${res.statusText}`);
    }
    const body = (await res.json()) as {
      result?: T;
      error?: { code?: number; message?: string; data?: unknown };
    };
    if (body.error) {
      throw new Error(
        `CKB RPC ${method} error (${body.error.code ?? "unknown"}): ${body.error.message ?? JSON.stringify(body.error)}`,
      );
    }
    return body.result as T;
  }

  throw new Error(
    `Cannot execute raw JSON-RPC "${method}": client exposes neither requestor.request, rawRpc, nor an HTTP(S) url`,
  );
}

interface RawIndexerTip {
  block_number: string;
  block_hash: string;
}

/**
 * Query CKB's built-in indexer tip via raw JSON-RPC `get_indexer_tip`
 * (CCC 1.24.0 does not expose `client.getIndexerTip`).
 */
export async function getIndexerTip(
  client: ccc.Client,
): Promise<{ blockNumber: bigint; blockHash: Hex }> {
  const raw = await rawRpcRequest<RawIndexerTip | null>(client, "get_indexer_tip", []);
  if (!raw || typeof raw.block_number !== "string" || typeof raw.block_hash !== "string") {
    throw new Error("get_indexer_tip returned empty or malformed response");
  }
  return {
    blockNumber: BigInt(raw.block_number),
    blockHash: ccc.hexFrom(raw.block_hash) as Hex,
  };
}

export interface RawCellsFilter {
  script?: ccc.ScriptLike;
  scriptLenRange?: [ccc.NumLike, ccc.NumLike];
  outputData?: ccc.HexLike;
  outputDataFilterMode?: "prefix" | "exact" | "partial";
  outputDataLenRange?: [ccc.NumLike, ccc.NumLike];
  outputCapacityRange?: [ccc.NumLike, ccc.NumLike];
  blockRange?: [ccc.NumLike, ccc.NumLike];
}

export interface RawCellsSearchKey {
  script: ccc.ScriptLike;
  scriptType: "lock" | "type";
  scriptSearchMode?: "prefix" | "exact" | "partial";
  filter?: RawCellsFilter;
  withData?: boolean;
}

export interface RawCellRecord {
  cell: ccc.Cell;
  blockNumber: bigint;
  txIndex: bigint;
}

interface RpcScript {
  code_hash: string;
  hash_type: string;
  args: string;
}

interface RpcIndexerCell {
  output: {
    capacity: string;
    lock: RpcScript;
    type: RpcScript | null;
  };
  output_data: string | null;
  out_point: {
    tx_hash: string;
    index: string;
  };
  block_number: string;
  tx_index: string;
}

interface RpcGetCellsResponse {
  objects: RpcIndexerCell[];
  last_cursor: string;
}

function serializeRpcScript(scriptLike: ccc.ScriptLike): RpcScript {
  const s = ccc.Script.from(scriptLike);
  return {
    code_hash: s.codeHash,
    hash_type: s.hashType,
    args: s.args,
  };
}

function serializeNumRange(range: [ccc.NumLike, ccc.NumLike]): [string, string] {
  return [ccc.numToHex(range[0]), ccc.numToHex(range[1])];
}

/**
 * Query CKB `get_cells` directly via raw JSON-RPC so `block_number` and `tx_index`
 * are preserved (CCC's `findCellsOnChain` strips them) and `ClientCacheMemory` is bypassed.
 */
export async function getCellsRaw(
  client: ccc.Client,
  searchKey: RawCellsSearchKey,
  order: "asc" | "desc" = "asc",
  limit: number | bigint | Hex = 100,
  cursor?: string,
): Promise<{ cells: RawCellRecord[]; lastCursor: string }> {
  const rpcKey: Record<string, unknown> = {
    script: serializeRpcScript(searchKey.script),
    script_type: searchKey.scriptType,
    script_search_mode: searchKey.scriptSearchMode ?? "prefix",
    with_data: searchKey.withData ?? true,
  };

  if (searchKey.filter) {
    const f = searchKey.filter;
    const rpcFilter: Record<string, unknown> = {};
    if (f.script) rpcFilter["script"] = serializeRpcScript(f.script);
    if (f.scriptLenRange) rpcFilter["script_len_range"] = serializeNumRange(f.scriptLenRange);
    if (f.outputData !== undefined) rpcFilter["output_data"] = ccc.hexFrom(f.outputData);
    if (f.outputDataFilterMode) rpcFilter["output_data_filter_mode"] = f.outputDataFilterMode;
    if (f.outputDataLenRange) {
      rpcFilter["output_data_len_range"] = serializeNumRange(f.outputDataLenRange);
    }
    if (f.outputCapacityRange) {
      rpcFilter["output_capacity_range"] = serializeNumRange(f.outputCapacityRange);
    }
    if (f.blockRange) rpcFilter["block_range"] = serializeNumRange(f.blockRange);
    if (Object.keys(rpcFilter).length > 0) {
      rpcKey["filter"] = rpcFilter;
    }
  }

  const limitHex =
    typeof limit === "string" ? limit : ccc.numToHex(typeof limit === "bigint" ? limit : BigInt(limit));
  const params: unknown[] =
    cursor && cursor !== "0x" ? [rpcKey, order, limitHex, cursor] : [rpcKey, order, limitHex];

  const resp = await rawRpcRequest<RpcGetCellsResponse>(client, "get_cells", params);
  const objects = Array.isArray(resp?.objects) ? resp.objects : [];

  const cells: RawCellRecord[] = objects.map((obj) => {
    const cell = ccc.Cell.from({
      outPoint: {
        txHash: obj.out_point.tx_hash,
        index: obj.out_point.index,
      },
      cellOutput: {
        capacity: obj.output.capacity,
        lock: {
          codeHash: obj.output.lock.code_hash,
          hashType: obj.output.lock.hash_type,
          args: obj.output.lock.args,
        },
        ...(obj.output.type
          ? {
              type: {
                codeHash: obj.output.type.code_hash,
                hashType: obj.output.type.hash_type,
                args: obj.output.type.args,
              },
            }
          : {}),
      },
      outputData: obj.output_data ?? "0x",
    });
    return {
      cell,
      blockNumber: BigInt(obj.block_number),
      txIndex: BigInt(obj.tx_index),
    };
  });

  return {
    cells,
    lastCursor: typeof resp?.last_cursor === "string" ? resp.last_cursor : "0x",
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface WaitForCommitOptions {
  timeoutMs?: number;
  pollMs?: number;
  onStatus?: (
    status: "pending" | "proposed" | "committed" | "indexer_synced" | "unknown",
    blockNumber?: bigint,
  ) => void;
}

interface RawGetTransactionResponse {
  transaction?: unknown;
  tx_status?: {
    status?: string;
    block_hash?: string | null;
    block_number?: string | null;
    reason?: string | null;
  };
}

interface RawHeaderResponse {
  number?: string;
}

async function queryTxStatus(
  client: ccc.Client,
  txHash: Hex,
): Promise<{
  status: string;
  blockNumber?: bigint;
  reason?: string;
}> {
  const internal = client as unknown as ClientWithInternals;
  const hasRawRpc =
    typeof internal.rawRpc === "function" ||
    typeof internal.requestor?.request === "function" ||
    (typeof internal.url === "string" && /^https?:\/\//i.test(internal.url));

  if (hasRawRpc) {
    const raw = await rawRpcRequest<RawGetTransactionResponse | null>(
      client,
      "get_transaction",
      [txHash],
    );
    const txStatus = raw?.tx_status;
    const status = txStatus?.status ?? "unknown";

    if (status === "rejected") {
      return {
        status: "rejected",
        ...(txStatus?.reason ? { reason: txStatus.reason } : {}),
      };
    }

    if (status === "committed") {
      if (typeof txStatus?.block_number === "string") {
        return { status: "committed", blockNumber: BigInt(txStatus.block_number) };
      }
      if (typeof txStatus?.block_hash === "string") {
        const header = await rawRpcRequest<RawHeaderResponse | null>(client, "get_header", [
          txStatus.block_hash,
        ]);
        if (typeof header?.number === "string") {
          return { status: "committed", blockNumber: BigInt(header.number) };
        }
      }
      // Fallback to CCC helper if raw header lacked number
      const cccRes = await client.getTransactionNoCache(txHash);
      if (cccRes?.blockNumber !== undefined) {
        return { status: "committed", blockNumber: cccRes.blockNumber };
      }
    }

    return { status };
  }

  // Fallback for lightweight unit-test mock clients implementing only getTransactionNoCache
  const res = await client.getTransactionNoCache(txHash);
  return {
    status: res?.status ?? "unknown",
    ...(res?.blockNumber !== undefined ? { blockNumber: res.blockNumber } : {}),
    ...(res?.reason !== undefined ? { reason: res.reason } : {}),
  };
}

/**
 * Wait until `txHash` is committed on-chain AND CKB's built-in indexer
 * (`get_indexer_tip`) has caught up to at least `txBlockNumber`.
 *
 * - Default `timeoutMs = 180_000` (safe for Pudge Testnet), `pollMs = 2_000`.
 * - Inspects raw `get_transaction` `tx_status` directly so rejected transactions
 *   (where CKB returns `transaction: null`) immediately throw `TransactionRejectedError`.
 */
export async function waitForCommitAndIndexer(
  client: ccc.Client,
  txHash: Hex,
  opts?: WaitForCommitOptions,
): Promise<{ blockNumber: bigint }> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  const pollMs = opts?.pollMs ?? DEFAULT_WAIT_POLL_MS;
  const deadline = Date.now() + timeoutMs;

  let committedBlock: bigint | undefined;
  let lastReportedStatus = "";

  while (committedBlock === undefined) {
    const res = await queryTxStatus(client, txHash);
    const status = res.status;

    if (status === "rejected") {
      throw new TransactionRejectedError(txHash, res.reason);
    }

    if (status === "committed" && res.blockNumber !== undefined) {
      committedBlock = res.blockNumber;
      opts?.onStatus?.("committed", committedBlock);
      break;
    }

    if (status !== lastReportedStatus) {
      lastReportedStatus = status;
      if (status === "pending" || status === "proposed" || status === "unknown") {
        opts?.onStatus?.(status);
      }
    }

    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for transaction ${txHash} to commit (last status: ${status})`,
      );
    }
    await sleep(pollMs);
  }

  while (true) {
    const indexerTip = await getIndexerTip(client);
    if (indexerTip.blockNumber >= committedBlock) {
      opts?.onStatus?.("indexer_synced", committedBlock);
      return { blockNumber: committedBlock };
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for indexer tip (${indexerTip.blockNumber.toString()}) to reach block ${committedBlock.toString()} for tx ${txHash}`,
      );
    }
    await sleep(pollMs);
  }
}
