import { ccc } from "@ckb-ccc/core";
import { decodeVaultConfig, type Hex, type VaultConfig } from "./config.js";
import {
  DEFAULT_FEE_RATE,
  DEFAULT_MAX_FEE_RATE,
  SHANNONS_PER_CKB,
  VAULT_CKB_RESERVE_SHANNONS,
  decodePeriodSince,
  encodePeriodSince,
} from "./constants.js";
import { getCellsRaw } from "./rpc.js";
import {
  AutopayValidationError,
  OwnerPreimageNotFoundError,
  type CancelOptions,
  type CancelResult,
  type CloseParams,
  type CloseResult,
  type CollectParams,
  type CollectResult,
  type CreateVaultParams,
  type CreateVaultResult,
  type OwnerModifyResult,
  type TopUpParams,
  type TxBuildOptions,
  type VaultCellInfo,
  type VaultOffer,
  type WithdrawParams,
} from "./types.js";
import {
  buildVaultLockForOffer,
  minCkbAmountForProvider,
  validateOffer,
  validateOwnerLock,
  validateProviderLock,
} from "./validation.js";

function toCellOutputLike(out: ccc.CellOutput): ccc.CellOutputLike {
  return {
    capacity: out.capacity,
    lock: out.lock,
    ...(out.type !== undefined ? { type: out.type } : {}),
  };
}

function toCellInputLike(cell: ccc.Cell, since?: bigint): ccc.CellInputLike {
  return {
    previousOutput: cell.outPoint,
    cellOutput: toCellOutputLike(cell.cellOutput),
    outputData: cell.outputData,
    ...(since !== undefined ? { since } : {}),
  };
}

function asTxLike(tx: ccc.Transaction): ccc.TransactionLike {
  return tx as unknown as ccc.TransactionLike;
}

function outPointKey(op: ccc.OutPointLike): string {
  const normalized = ccc.OutPoint.from(op);
  return `${normalized.txHash.toLowerCase()}:${normalized.index.toString()}`;
}

function occupiedCapacityShannons(
  output: ccc.CellOutput | ccc.CellOutputLike,
  dataByteLen: number,
): bigint {
  const normalized =
    output instanceof ccc.CellOutput ? output : ccc.CellOutput.from(output);
  const occupiedBytes = normalized.occupiedSize + dataByteLen;
  return BigInt(occupiedBytes) * SHANNONS_PER_CKB;
}

function computeTimingGapWarning(params: {
  lastPaymentBlock?: bigint;
  graceBlocks?: bigint;
  currentTip?: bigint;
}): string | undefined {
  if (
    params.lastPaymentBlock === undefined ||
    params.graceBlocks === undefined ||
    params.currentTip === undefined
  ) {
    return undefined;
  }
  const elapsed = params.currentTip - params.lastPaymentBlock;
  if (elapsed > params.graceBlocks) {
    const gapBlocks = elapsed - params.graceBlocks;
    return `Access gap warning: currentTip (${params.currentTip.toString()}) - lastPaymentBlock (${params.lastPaymentBlock.toString()}) = ${elapsed.toString()} > graceBlocks (${params.graceBlocks.toString()}). Modifying the vault now resets the relative since clock and will interrupt HTTP 402 access for ${gapBlocks.toString()} blocks; consider waiting until right after the next collection.`;
  }
  return undefined;
}

async function resolveInputLock(
  client: ccc.Client,
  input: ccc.CellInput,
): Promise<ccc.Script | undefined> {
  if (input.cellOutput) {
    return input.cellOutput.lock;
  }
  const prev = await client.getCell(input.previousOutput);
  return prev?.cellOutput.lock;
}

async function signAndOptionallySend(
  signer: ccc.Signer,
  tx: ccc.Transaction,
  opts?: TxBuildOptions,
): Promise<{ txHash: Hex; tx: ccc.Transaction }> {
  const maxFeeRate = opts?.maxFeeRate ?? DEFAULT_MAX_FEE_RATE;
  if (opts?.buildOnly || opts?.dryRun) {
    const prepared = await signer.prepareTransaction(asTxLike(tx));
    return { txHash: prepared.hash() as Hex, tx: prepared };
  }
  const signed = await signer.signTransaction(asTxLike(tx));
  const txHash = (await signer.client.sendTransaction(asTxLike(signed), undefined, {
    maxFeeRate,
  })) as Hex;
  return { txHash, tx: signed };
}

/**
 * Resolve and validate the recommended `owner_lock` for a `Signer`
 * (`Secp256k1Blake160` 20B or MetaMask `OmniLock 0x12` flag `0x00` 22B).
 */
export async function resolveOwnerLockForSigner(signer: ccc.Signer): Promise<ccc.Script> {
  const addrObj = await signer.getRecommendedAddressObj();
  return validateOwnerLock(signer.client, addrObj.script);
}

/**
 * Find live plain-CKB cells (no type script, empty data) locked by `lock`.
 * Never returns xUDT/Spore/typed cells or cells carrying non-empty data.
 */
export async function findPlainCkbCellsAtLock(
  client: ccc.Client,
  lockLike: ccc.ScriptLike,
  limit = 20,
): Promise<ccc.Cell[]> {
  const lock = ccc.Script.from(lockLike);
  const found: ccc.Cell[] = [];
  for await (const cell of client.findCells(
    {
      script: lock,
      scriptType: "lock",
      scriptSearchMode: "exact",
      filter: {
        scriptLenRange: [0, 1],
        outputDataLenRange: [0, 1],
      },
    },
    "asc",
    Math.min(limit, 50),
  )) {
    // Double-check client-side in case of mock or cache returning non-plain cells.
    if (
      cell.cellOutput.lock.eq(lock) &&
      cell.cellOutput.type == null &&
      ccc.bytesFrom(cell.outputData).length === 0
    ) {
      found.push(cell);
      if (found.length >= limit) {
        break;
      }
    }
  }
  return found;
}

/**
 * Ensure `tx.inputs` contains at least one cell locked by `ownerLock` so:
 * - Owner Mode is authorized on-chain (Decision 5), and
 * - `owner_lock` preimage is recorded on-chain during `createVault` for Decision 11 `close`.
 *
 * When pulling an auth input, ONLY selects plain-CKB cells (`type == null && data == 0x`)
 * so xUDT/Spore cells are never accidentally burned.
 * Returns `true` if a new plain-CKB cell was added, `false` if an `ownerLock` input was already present.
 */
export async function ensurePlainCkbOwnerInput(
  tx: ccc.Transaction,
  signer: ccc.Signer,
  ownerLockLike: ccc.ScriptLike,
): Promise<boolean> {
  const ownerLock = ccc.Script.from(ownerLockLike);
  const existingOutPoints = new Set<string>();

  for (const input of tx.inputs) {
    existingOutPoints.add(outPointKey(input.previousOutput));
    const lock = await resolveInputLock(signer.client, input);
    if (lock && lock.eq(ownerLock)) {
      return false;
    }
  }

  const plainCells = await findPlainCkbCellsAtLock(signer.client, ownerLock, 20);
  const candidate = plainCells.find((c) => !existingOutPoints.has(outPointKey(c.outPoint)));
  if (!candidate) {
    const minCkb = minCkbAmountForProvider(ownerLock) / SHANNONS_PER_CKB;
    throw new AutopayValidationError(
      "INSUFFICIENT_OWNER_AUTH_CELL",
      `Insufficient plain-CKB auth cell at owner_lock: fund at least ${minCkb.toString()} CKB (plain CKB, no type/data) to your recommended owner_lock address to authorize Owner Mode.`,
    );
  }

  tx.addInput(toCellInputLike(candidate));
  return true;
}

/**
 * Append a clean 16-byte xUDT change output to `ownerLock` whenever
 * `inputsUdtBalance > outputsUdtBalance` (prevents silent RFC 0025 xUDT burning).
 * Returns the UDT change amount appended (`0n` if none needed).
 */
export async function appendUdtChangeIfNeeded(
  tx: ccc.Transaction,
  client: ccc.Client,
  ownerLockLike: ccc.ScriptLike,
  tokenTypeLike: ccc.ScriptLike,
): Promise<bigint> {
  const ownerLock = ccc.Script.from(ownerLockLike);
  const tokenType = ccc.Script.from(tokenTypeLike);
  const inputsBalance = await tx.getInputsUdtBalance(client, tokenType);
  const outputsBalance = tx.getOutputsUdtBalance(tokenType);
  const udtChange = inputsBalance - outputsBalance;
  if (udtChange < 0n) {
    throw new AutopayValidationError(
      "INSUFFICIENT_UDT_BALANCE",
      `Insufficient xUDT balance: inputs=${inputsBalance.toString()}, outputs=${outputsBalance.toString()}`,
    );
  }
  if (udtChange > 0n) {
    tx.addOutput(
      {
        lock: ownerLock,
        type: tokenType,
      },
      ccc.numLeToBytes(udtChange, 16),
    );
  }
  return udtChange;
}

/**
 * Check whether broadcasting `tx` would leave 0 live plain-CKB cells at `ownerLock`
 * (which would deadlock Owner Mode `cancel`/`rescue`/`topUp` until >= 61/63 CKB is funded).
 */
export async function checkZeroCellDeadlockWarning(
  client: ccc.Client,
  ownerLockLike: ccc.ScriptLike,
  tx: ccc.Transaction,
): Promise<string | undefined> {
  const ownerLock = ccc.Script.from(ownerLockLike);

  // If the transaction itself creates at least one plain-CKB output back to ownerLock, we are safe.
  for (let i = 0; i < tx.outputs.length; i++) {
    const out = tx.outputs[i];
    const data = tx.outputsData[i] ?? "0x";
    if (
      out &&
      out.lock.eq(ownerLock) &&
      out.type == null &&
      ccc.bytesFrom(data).length === 0
    ) {
      return undefined;
    }
  }

  const spentKeys = new Set<string>(tx.inputs.map((inp) => outPointKey(inp.previousOutput)));
  const livePlain = await findPlainCkbCellsAtLock(client, ownerLock, 20);
  const remaining = livePlain.filter((c) => !spentKeys.has(outPointKey(c.outPoint)));

  if (remaining.length === 0) {
    const minCkb = minCkbAmountForProvider(ownerLock) / SHANNONS_PER_CKB;
    return `Zero-cell deadlock warning: this transaction spends your last plain-CKB cell at owner_lock without creating a plain-CKB change output. You will not be able to cancel, rescue, or top up this vault until you fund at least ${minCkb.toString()} CKB to your owner_lock address.`;
  }
  return undefined;
}

/**
 * BP-1: Create an Autopay Vault cell (Output[0]) and immediately pay Period 1 to the Provider (Output[1]).
 */
export async function createVault(
  signer: ccc.Signer,
  params: CreateVaultParams,
): Promise<CreateVaultResult> {
  const client = signer.client;
  const ownerLock = await resolveOwnerLockForSigner(signer);
  await validateOffer(
    client,
    params.offer,
    params.allowShortPeriodDevnet !== undefined
      ? { allowShortPeriodDevnet: params.allowShortPeriodDevnet }
      : undefined,
  );

  const providerLock = ccc.Script.from(params.offer.providerLock);
  const periodSince = encodePeriodSince(params.offer.periodBlocks);
  const config: VaultConfig = {
    providerLockHash: providerLock.hash() as Hex,
    ownerLockHash: ownerLock.hash() as Hex,
    amount: params.offer.amount,
    periodSince,
  };
  const vaultLock = buildVaultLockForOffer(params.offer, ownerLock.hash() as Hex);
  const feeRate = params.feeRate ?? DEFAULT_FEE_RATE;
  const maxFeeRate = params.maxFeeRate ?? DEFAULT_MAX_FEE_RATE;

  let tx: ccc.Transaction;

  if (params.offer.tokenType == null) {
    // CKB Mode
    const minDeposit = VAULT_CKB_RESERVE_SHANNONS + params.offer.amount;
    if (params.depositAmount < minDeposit) {
      throw new AutopayValidationError(
        "INSUFFICIENT_VAULT_DEPOSIT",
        `CKB vault deposit (${params.depositAmount.toString()}) must cover at least 1 charge plus 129 CKB reserve (>= ${minDeposit.toString()} shannons)`,
      );
    }

    tx = ccc.Transaction.from({
      outputs: [
        { lock: vaultLock, capacity: params.depositAmount },
        { lock: providerLock, capacity: params.offer.amount },
      ],
      outputsData: ["0x", "0x"],
    });
  } else {
    // xUDT Mode
    if (params.depositAmount < params.offer.amount) {
      throw new AutopayValidationError(
        "INSUFFICIENT_VAULT_DEPOSIT",
        `xUDT vault deposit (${params.depositAmount.toString()}) must cover at least 1 charge (>= ${params.offer.amount.toString()})`,
      );
    }
    const tokenType = ccc.Script.from(params.offer.tokenType);
    const minVaultCap = occupiedCapacityShannons({ capacity: 0n, lock: vaultLock, type: tokenType }, 16);
    const vaultCap = params.vaultCapacity ?? minVaultCap;
    if (vaultCap < minVaultCap) {
      throw new AutopayValidationError(
        "INSUFFICIENT_VAULT_CAPACITY",
        `xUDT vaultCapacity (${vaultCap.toString()}) must be >= occupied capacity (${minVaultCap.toString()} shannons)`,
      );
    }
    const payoutCap = occupiedCapacityShannons({ capacity: 0n, lock: providerLock, type: tokenType }, 16);

    tx = ccc.Transaction.from({
      outputs: [
        { lock: vaultLock, type: tokenType, capacity: vaultCap },
        { lock: providerLock, type: tokenType, capacity: payoutCap },
      ],
      outputsData: [
        ccc.numLeToBytes(params.depositAmount, 16),
        ccc.numLeToBytes(params.offer.amount, 16),
      ],
    });

    await tx.completeInputsByUdt(signer, tokenType);
    await appendUdtChangeIfNeeded(tx, client, ownerLock, tokenType);
    await tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.XUdt);
  }

  // Guarantee >= 1 plain-CKB owner_lock input so owner_lock preimage is always on-chain (Decision 11).
  await ensurePlainCkbOwnerInput(tx, signer, ownerLock);
  await tx.completeInputsByCapacity(signer);
  await tx.completeFeeChangeToLock(signer, ownerLock, feeRate, undefined, { maxFeeRate });

  const warnings: string[] = [];
  const deadlockWarn = await checkZeroCellDeadlockWarning(client, ownerLock, tx);
  if (deadlockWarn) {
    warnings.push(deadlockWarn);
  }

  const { txHash, tx: finalTx } = await signAndOptionallySend(signer, tx, params);
  return {
    txHash,
    tx: finalTx,
    vaultLock,
    ownerLock,
    config,
    warnings,
  };
}

/**
 * BP-4 (Top-up): Add CKB or xUDT balance to a live vault in Owner Mode.
 */
export async function topUp(
  signer: ccc.Signer,
  params: TopUpParams,
): Promise<OwnerModifyResult> {
  if (params.addAmount <= 0n) {
    throw new AutopayValidationError("INVALID_TOP_UP_AMOUNT", "addAmount must be > 0");
  }

  const client = signer.client;
  const ownerLock = await resolveOwnerLockForSigner(signer);
  const config = decodeVaultConfig(params.vaultCell.cellOutput.lock.args);
  if (config.ownerLockHash.toLowerCase() !== ownerLock.hash().toLowerCase()) {
    throw new AutopayValidationError(
      "OWNER_MISMATCH",
      `Vault ownerLockHash (${config.ownerLockHash}) does not match signer ownerLock (${ownerLock.hash()})`,
    );
  }

  const feeRate = params.feeRate ?? DEFAULT_FEE_RATE;
  const maxFeeRate = params.maxFeeRate ?? DEFAULT_MAX_FEE_RATE;
  const tokenType = params.vaultCell.cellOutput.type;

  const MAX_U64 = (1n << 64n) - 1n;
  const MAX_U128 = (1n << 128n) - 1n;

  let tx: ccc.Transaction;
  if (tokenType == null) {
    const newCap = params.vaultCell.cellOutput.capacity + params.addAmount;
    if (newCap > MAX_U64) {
      throw new AutopayValidationError(
        "CAPACITY_OVERFLOW",
        `Updated CKB vault capacity (${newCap.toString()}) exceeds uint64 max`,
      );
    }
    if (newCap < VAULT_CKB_RESERVE_SHANNONS) {
      throw new AutopayValidationError(
        "INSUFFICIENT_VAULT_CAPACITY",
        `Updated CKB vault capacity (${newCap.toString()}) must be >= 129 CKB`,
      );
    }
    tx = ccc.Transaction.from({
      inputs: [toCellInputLike(params.vaultCell, 0n)],
      outputs: [
        {
          lock: params.vaultCell.cellOutput.lock,
          capacity: newCap,
        },
      ],
      outputsData: ["0x"],
    });
  } else {
    const dataBytes = ccc.bytesFrom(params.vaultCell.outputData);
    if (dataBytes.length < 16) {
      throw new AutopayValidationError(
        "INVALID_VAULT_UDT_DATA",
        `xUDT vault cell data must be >= 16 bytes, got ${dataBytes.length}`,
      );
    }
    const currentTokens = ccc.numFromBytes(dataBytes.slice(0, 16));
    const newTokens = currentTokens + params.addAmount;
    if (newTokens > MAX_U128) {
      throw new AutopayValidationError(
        "UDT_AMOUNT_OVERFLOW",
        `Updated xUDT vault balance (${newTokens.toString()}) exceeds uint128 max`,
      );
    }

    tx = ccc.Transaction.from({
      inputs: [toCellInputLike(params.vaultCell, 0n)],
      outputs: [
        {
          lock: params.vaultCell.cellOutput.lock,
          type: tokenType,
          capacity: params.vaultCell.cellOutput.capacity,
        },
      ],
      outputsData: [ccc.numLeToBytes(newTokens, 16)],
    });

    await tx.completeInputsByUdt(signer, tokenType);
    await appendUdtChangeIfNeeded(tx, client, ownerLock, tokenType);
    await tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.XUdt);
  }

  tx.addCellDeps(params.vaultCodeCellDep);
  await ensurePlainCkbOwnerInput(tx, signer, ownerLock);
  await tx.completeInputsByCapacity(signer);
  await tx.completeFeeChangeToLock(signer, ownerLock, feeRate, undefined, { maxFeeRate });

  const warnings: string[] = [];
  const gapWarn = computeTimingGapWarning({
    ...(params.lastPaymentBlock !== undefined ? { lastPaymentBlock: params.lastPaymentBlock } : {}),
    ...(params.graceBlocks !== undefined ? { graceBlocks: params.graceBlocks } : {}),
    ...(params.currentTip !== undefined ? { currentTip: params.currentTip } : {}),
  });
  if (gapWarn) warnings.push(gapWarn);
  const deadlockWarn = await checkZeroCellDeadlockWarning(client, ownerLock, tx);
  if (deadlockWarn) warnings.push(deadlockWarn);

  const { txHash, tx: finalTx } = await signAndOptionallySend(signer, tx, params);
  return {
    txHash,
    tx: finalTx,
    warnings,
    ...(warnings[0] !== undefined ? { warning: warnings[0] } : {}),
  };
}

/**
 * BP-4 (Partial Withdraw): Withdraw part of a vault's balance in Owner Mode while keeping the vault live.
 */
export async function partialWithdraw(
  signer: ccc.Signer,
  params: WithdrawParams,
): Promise<OwnerModifyResult> {
  if (params.withdrawAmount <= 0n) {
    throw new AutopayValidationError("INVALID_WITHDRAW_AMOUNT", "withdrawAmount must be > 0");
  }

  const client = signer.client;
  const ownerLock = await resolveOwnerLockForSigner(signer);
  const config = decodeVaultConfig(params.vaultCell.cellOutput.lock.args);
  if (config.ownerLockHash.toLowerCase() !== ownerLock.hash().toLowerCase()) {
    throw new AutopayValidationError(
      "OWNER_MISMATCH",
      `Vault ownerLockHash (${config.ownerLockHash}) does not match signer ownerLock (${ownerLock.hash()})`,
    );
  }

  const feeRate = params.feeRate ?? DEFAULT_FEE_RATE;
  const maxFeeRate = params.maxFeeRate ?? DEFAULT_MAX_FEE_RATE;
  const tokenType = params.vaultCell.cellOutput.type;
  const warnings: string[] = [];

  let tx: ccc.Transaction;
  if (tokenType == null) {
    if (params.withdrawAmount > params.vaultCell.cellOutput.capacity) {
      throw new AutopayValidationError(
        "WITHDRAW_EXCEEDS_BALANCE",
        "withdrawAmount exceeds vault capacity",
      );
    }
    const newCap = params.vaultCell.cellOutput.capacity - params.withdrawAmount;
    if (newCap < VAULT_CKB_RESERVE_SHANNONS) {
      throw new AutopayValidationError(
        "WITHDRAW_BELOW_RESERVE",
        `Remaining CKB vault capacity (${newCap.toString()}) must stay >= 129 CKB (${VAULT_CKB_RESERVE_SHANNONS.toString()} shannons); use cancel() to reclaim the reserve`,
      );
    }
    if (newCap - VAULT_CKB_RESERVE_SHANNONS < config.amount) {
      warnings.push(
        `Low remaining balance warning: vault free balance (${(newCap - VAULT_CKB_RESERVE_SHANNONS).toString()}) is now below 1 charge (${config.amount.toString()}), making the vault eligible for permissionless close after 1 period.`,
      );
    }
    tx = ccc.Transaction.from({
      inputs: [toCellInputLike(params.vaultCell, 0n)],
      outputs: [
        {
          lock: params.vaultCell.cellOutput.lock,
          capacity: newCap,
        },
      ],
      outputsData: ["0x"],
    });
  } else {
    const dataBytes = ccc.bytesFrom(params.vaultCell.outputData);
    if (dataBytes.length < 16) {
      throw new AutopayValidationError(
        "INVALID_VAULT_UDT_DATA",
        `xUDT vault cell data must be >= 16 bytes, got ${dataBytes.length}`,
      );
    }
    const currentTokens = ccc.numFromBytes(dataBytes.slice(0, 16));
    if (params.withdrawAmount > currentTokens) {
      throw new AutopayValidationError(
        "WITHDRAW_EXCEEDS_BALANCE",
        `withdrawAmount (${params.withdrawAmount.toString()}) exceeds vault token balance (${currentTokens.toString()})`,
      );
    }
    const remainingTokens = currentTokens - params.withdrawAmount;
    if (remainingTokens < config.amount) {
      warnings.push(
        `Low remaining balance warning: vault token balance (${remainingTokens.toString()}) is now below 1 charge (${config.amount.toString()}), making the vault eligible for permissionless close after 1 period.`,
      );
    }

    const withdrawCap = occupiedCapacityShannons({ capacity: 0n, lock: ownerLock, type: tokenType }, 16);
    tx = ccc.Transaction.from({
      inputs: [toCellInputLike(params.vaultCell, 0n)],
      outputs: [
        {
          lock: params.vaultCell.cellOutput.lock,
          type: tokenType,
          capacity: params.vaultCell.cellOutput.capacity,
        },
        {
          lock: ownerLock,
          type: tokenType,
          capacity: withdrawCap,
        },
      ],
      outputsData: [
        ccc.numLeToBytes(remainingTokens, 16),
        ccc.numLeToBytes(params.withdrawAmount, 16),
      ],
    });
    await tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.XUdt);
  }

  tx.addCellDeps(params.vaultCodeCellDep);
  await ensurePlainCkbOwnerInput(tx, signer, ownerLock);
  await tx.completeInputsByCapacity(signer);
  await tx.completeFeeChangeToLock(signer, ownerLock, feeRate, undefined, { maxFeeRate });

  const gapWarn = computeTimingGapWarning({
    ...(params.lastPaymentBlock !== undefined ? { lastPaymentBlock: params.lastPaymentBlock } : {}),
    ...(params.graceBlocks !== undefined ? { graceBlocks: params.graceBlocks } : {}),
    ...(params.currentTip !== undefined ? { currentTip: params.currentTip } : {}),
  });
  if (gapWarn) warnings.unshift(gapWarn);
  const deadlockWarn = await checkZeroCellDeadlockWarning(client, ownerLock, tx);
  if (deadlockWarn) warnings.push(deadlockWarn);

  const { txHash, tx: finalTx } = await signAndOptionallySend(signer, tx, params);
  return {
    txHash,
    tx: finalTx,
    warnings,
    ...(warnings[0] !== undefined ? { warning: warnings[0] } : {}),
  };
}

/**
 * BP-5: Cancel (or rescue) one or more vaults in Owner Mode, returning 100% of CKB and xUDT tokens
 * to `ownerLock` without burning any tokens across multiple xUDT token types.
 */
export async function cancel(
  signer: ccc.Signer,
  vaultCells: ccc.Cell[],
  opts: CancelOptions,
): Promise<CancelResult> {
  if (!Array.isArray(vaultCells) || vaultCells.length === 0) {
    throw new AutopayValidationError("EMPTY_VAULT_LIST", "cancel requires at least 1 vault cell");
  }

  const client = signer.client;
  const ownerLock = await resolveOwnerLockForSigner(signer);
  const ownerHashLower = ownerLock.hash().toLowerCase();

  // Validate ownership and uniqueness of EVERY vault cell, and aggregate xUDT balances by type.hash().
  const seenOutPoints = new Set<string>();
  const tokenTotals = new Map<Hex, { type: ccc.Script; total: bigint }>();
  let hasAnyXudtVault = false;
  let xudtInfo: ccc.ScriptInfo | undefined;
  try {
    xudtInfo = await client.getKnownScript(ccc.KnownScript.XUdt);
  } catch {
    xudtInfo = undefined;
  }

  for (const v of vaultCells) {
    const opKey = outPointKey(v.outPoint);
    if (seenOutPoints.has(opKey)) {
      throw new AutopayValidationError(
        "DUPLICATE_VAULT_OUTPOINT",
        `Duplicate vault outPoint ${opKey} passed to cancel()`,
      );
    }
    seenOutPoints.add(opKey);

    const cfg = decodeVaultConfig(v.cellOutput.lock.args);
    if (cfg.ownerLockHash.toLowerCase() !== ownerHashLower) {
      throw new AutopayValidationError(
        "OWNER_MISMATCH",
        `Vault ${v.outPoint.txHash}:${v.outPoint.index.toString()} belongs to ${cfg.ownerLockHash}, not signer ownerLock ${ownerLock.hash()}`,
      );
    }
    const tokenType = v.cellOutput.type;
    if (tokenType != null) {
      const isKnownXudt =
        xudtInfo === undefined ||
        (tokenType.codeHash.toLowerCase() === xudtInfo.codeHash.toLowerCase() &&
          tokenType.hashType === xudtInfo.hashType);
      const bytes = ccc.bytesFrom(v.outputData);
      if (isKnownXudt) {
        hasAnyXudtVault = true;
      }
      // Decode 16B UDT balance when present; if a misconfigured typed vault has < 16B data,
      // allow Owner-Mode emergency rescue back to plain CKB rather than stranding funds.
      if (bytes.length >= 16) {
        const amt = ccc.numFromBytes(bytes.slice(0, 16));
        if (amt > 0n) {
          const typeHash = tokenType.hash() as Hex;
          const existing = tokenTotals.get(typeHash);
          if (existing) {
            existing.total += amt;
          } else {
            tokenTotals.set(typeHash, { type: tokenType, total: amt });
          }
        }
      }
    }
  }

  const outputs: ccc.CellOutputLike[] = [];
  const outputsData: ccc.BytesLike[] = [];

  for (const { type, total } of tokenTotals.values()) {
    const cap = occupiedCapacityShannons({ capacity: 0n, lock: ownerLock, type }, 16);
    outputs.push({
      lock: ownerLock,
      type,
      capacity: cap,
    });
    outputsData.push(ccc.numLeToBytes(total, 16));
  }

  const tx = ccc.Transaction.from({
    inputs: vaultCells.map((v) => toCellInputLike(v, 0n)),
    outputs,
    outputsData,
  });

  tx.addCellDeps(opts.vaultCodeCellDep);
  if (hasAnyXudtVault) {
    await tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.XUdt);
  }

  await ensurePlainCkbOwnerInput(tx, signer, ownerLock);
  await tx.completeInputsByCapacity(signer);

  const feeRate = opts.feeRate ?? DEFAULT_FEE_RATE;
  const maxFeeRate = opts.maxFeeRate ?? DEFAULT_MAX_FEE_RATE;
  await tx.completeFeeChangeToLock(signer, ownerLock, feeRate, undefined, { maxFeeRate });

  const warnings: string[] = [];
  const deadlockWarn = await checkZeroCellDeadlockWarning(client, ownerLock, tx);
  if (deadlockWarn) {
    warnings.push(deadlockWarn);
  }

  const { txHash, tx: finalTx } = await signAndOptionallySend(signer, tx, opts);
  return {
    txHash,
    tx: finalTx,
    warnings,
  };
}

/**
 * BP-2 & BP-3: Collect one recurring charge from a mature vault cell.
 * - CKB mode (BP-2): enforces `feeLock !== providerLock` (Decision 7).
 * - xUDT mode (BP-3):
 *   - Variant A (2-signer merge): when `providerSigner` AND clean 16B `providerTokenCell` are supplied.
 *     Follows strict order: `addCellDeps` -> `providerSigner.prepareTransaction` -> `completeFeeBy(feeSigner)` ->
 *     `providerSigner.signOnlyTransaction` -> `feeSigner.signOnlyTransaction` -> `client.sendTransaction`.
 *   - Variant B (fallback): when no clean provider `T` cell or `providerSigner` is supplied.
 */
export async function collect(
  feeSigner: ccc.Signer,
  params: CollectParams,
): Promise<CollectResult> {
  const client = feeSigner.client;
  const config = decodeVaultConfig(params.vaultCell.cellOutput.lock.args);
  decodePeriodSince(config.periodSince);
  if (config.amount <= 0n) {
    throw new AutopayValidationError(
      "ZERO_AMOUNT",
      "VaultConfig.amount must be > 0 for collect()",
    );
  }

  const providerLock = await validateProviderLock(client, params.providerLock);
  if (providerLock.hash().toLowerCase() !== config.providerLockHash.toLowerCase()) {
    throw new AutopayValidationError(
      "PROVIDER_MISMATCH",
      `providerLock hash (${providerLock.hash()}) does not match VaultConfig.providerLockHash (${config.providerLockHash})`,
    );
  }

  const feeLock = (await feeSigner.getRecommendedAddressObj()).script;
  const feeRate = params.feeRate ?? DEFAULT_FEE_RATE;
  const maxFeeRate = params.maxFeeRate ?? DEFAULT_MAX_FEE_RATE;
  const tokenType = params.vaultCell.cellOutput.type;

  if (tokenType == null) {
    // BP-2: CKB mode
    if (feeLock.eq(providerLock)) {
      throw new AutopayValidationError(
        "FEE_LOCK_EQUALS_PROVIDER_LOCK",
        "In CKB mode, Keeper feeSigner lock must differ from providerLock (Decision 7: paying fee from a provider cell causes net receipt < amount -> Error::Underpaid)",
      );
    }

    const dataBytes = ccc.bytesFrom(params.vaultCell.outputData);
    if (dataBytes.length !== 0) {
      throw new AutopayValidationError(
        "BAD_VAULT_INPUT_DATA",
        `CKB vault cell must have empty outputData for collect, got ${dataBytes.length} bytes`,
      );
    }

    const inCap = params.vaultCell.cellOutput.capacity;
    const occupied = occupiedCapacityShannons(params.vaultCell.cellOutput, 0);
    if (inCap < occupied + config.amount) {
      throw new AutopayValidationError(
        "INSUFFICIENT_VAULT_BALANCE",
        `CKB vault free balance (${(inCap - occupied).toString()}) is below charge amount (${config.amount.toString()}); use close() instead`,
      );
    }

    const tx = ccc.Transaction.from({
      inputs: [toCellInputLike(params.vaultCell, config.periodSince)],
      outputs: [
        {
          lock: params.vaultCell.cellOutput.lock,
          capacity: inCap - config.amount,
        },
        {
          lock: providerLock,
          capacity: config.amount,
        },
      ],
      outputsData: ["0x", "0x"],
    });

    tx.addCellDeps(params.vaultCodeCellDep);
    await tx.completeInputsByCapacity(feeSigner);
    await tx.completeFeeBy(feeSigner, feeRate, undefined, { maxFeeRate });

    const { txHash, tx: finalTx } = await signAndOptionallySend(feeSigner, tx, params);
    return { txHash, tx: finalTx, mode: "ckb" };
  }

  // BP-3: xUDT mode
  const vaultData = ccc.bytesFrom(params.vaultCell.outputData);
  if (vaultData.length !== 16) {
    throw new AutopayValidationError(
      "BAD_VAULT_INPUT_DATA",
      `xUDT vault cell must have exact 16-byte outputData for collect, got ${vaultData.length} bytes`,
    );
  }
  const inTokens = ccc.numFromBytes(vaultData);
  if (inTokens < config.amount) {
    throw new AutopayValidationError(
      "INSUFFICIENT_VAULT_BALANCE",
      `xUDT vault token balance (${inTokens.toString()}) is below charge amount (${config.amount.toString()}); use close() instead`,
    );
  }
  const succTokens = inTokens - config.amount;

  if (params.providerSigner && params.providerTokenCell) {
    // Variant A: 2-signer merge into clean 16B provider T cell
    const pCell = params.providerTokenCell;
    if (!pCell.cellOutput.lock.eq(providerLock)) {
      throw new AutopayValidationError(
        "INVALID_PROVIDER_TOKEN_CELL",
        "providerTokenCell lock does not match providerLock",
      );
    }
    if (!pCell.cellOutput.type || !pCell.cellOutput.type.eq(tokenType)) {
      throw new AutopayValidationError(
        "INVALID_PROVIDER_TOKEN_CELL",
        "providerTokenCell type does not match vault tokenType",
      );
    }
    const pData = ccc.bytesFrom(pCell.outputData);
    if (pData.length !== 16) {
      throw new AutopayValidationError(
        "INVALID_PROVIDER_TOKEN_CELL",
        `providerTokenCell must have exact 16-byte data for merge, got ${pData.length} bytes`,
      );
    }
    const pBal = ccc.numFromBytes(pData);
    const MAX_U128 = (1n << 128n) - 1n;
    if (pBal + config.amount > MAX_U128) {
      throw new AutopayValidationError(
        "UDT_AMOUNT_OVERFLOW",
        `Merged provider xUDT balance (${(pBal + config.amount).toString()}) exceeds uint128 max`,
      );
    }

    let tx = ccc.Transaction.from({
      inputs: [
        toCellInputLike(params.vaultCell, config.periodSince),
        toCellInputLike(pCell, 0n),
      ],
      outputs: [
        {
          lock: params.vaultCell.cellOutput.lock,
          type: tokenType,
          capacity: params.vaultCell.cellOutput.capacity,
        },
        {
          lock: providerLock,
          type: tokenType,
          capacity: pCell.cellOutput.capacity,
        },
      ],
      outputsData: [
        ccc.numLeToBytes(succTokens, 16),
        ccc.numLeToBytes(pBal + config.amount, 16),
      ],
    });

    // Step A: add script cellDeps
    tx.addCellDeps(params.vaultCodeCellDep);
    await tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.XUdt);
    // Step B: prepare providerSigner BEFORE computing fee (adds witness placeholder + cellDeps)
    tx = await params.providerSigner.prepareTransaction(asTxLike(tx));
    // Step C: complete fee with feeSigner over full tx size
    await tx.completeFeeBy(feeSigner, feeRate, undefined, { maxFeeRate });

    if (params.buildOnly || params.dryRun) {
      return { txHash: tx.hash() as Hex, tx, mode: "xudt-merge" };
    }

    // Step D & E: sign with providerSigner, then feeSigner
    tx = await params.providerSigner.signOnlyTransaction(asTxLike(tx));
    tx = await feeSigner.signOnlyTransaction(asTxLike(tx));
    // Step F: broadcast
    const txHash = (await client.sendTransaction(asTxLike(tx), undefined, {
      maxFeeRate,
    })) as Hex;
    return { txHash, tx, mode: "xudt-merge" };
  }

  // Variant B: Fallback creating a new clean 16B provider payout cell paid by feeSigner
  const payoutCap = occupiedCapacityShannons({ capacity: 0n, lock: providerLock, type: tokenType }, 16);
  const tx = ccc.Transaction.from({
    inputs: [toCellInputLike(params.vaultCell, config.periodSince)],
    outputs: [
      {
        lock: params.vaultCell.cellOutput.lock,
        type: tokenType,
        capacity: params.vaultCell.cellOutput.capacity,
      },
      {
        lock: providerLock,
        type: tokenType,
        capacity: payoutCap,
      },
    ],
    outputsData: [
      ccc.numLeToBytes(succTokens, 16),
      ccc.numLeToBytes(config.amount, 16),
    ],
  });

  tx.addCellDeps(params.vaultCodeCellDep);
  await tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.XUdt);
  await tx.completeInputsByCapacity(feeSigner);
  await tx.completeFeeBy(feeSigner, feeRate, undefined, { maxFeeRate });

  const { txHash, tx: finalTx } = await signAndOptionallySend(feeSigner, tx, params);
  return { txHash, tx: finalTx, mode: "xudt-fallback" };
}

/**
 * Resolve the full `owner_lock` `Script` preimage from the vault's earliest on-chain transactions
 * (Decision 11). Bounded by `maxTxs` (default 5) and `maxInputs` per tx (default 64) to prevent
 * RPC amplification DoS. Safe to cache indefinitely by `ownerLockHash` because blake2b-256 is immutable.
 */
export async function resolveOwnerLockPreimage(
  client: ccc.Client,
  vaultLockLike: ccc.ScriptLike,
  ownerLockHash: Hex,
  cache?: Map<Hex, ccc.Script>,
  opts?: { maxTxs?: number; maxInputs?: number },
): Promise<ccc.Script | undefined> {
  const targetHash = ownerLockHash.toLowerCase() as Hex;
  const cached = cache?.get(targetHash);
  if (cached) {
    return cached;
  }

  const vaultLock = ccc.Script.from(vaultLockLike);
  const maxTxs = Math.max(1, opts?.maxTxs ?? 5);
  const maxInputs = Math.max(1, opts?.maxInputs ?? 64);

  const candidateTxHashes: Hex[] = [];
  for await (const rec of client.findTransactions(
    {
      script: vaultLock,
      scriptType: "lock",
      scriptSearchMode: "exact",
      groupByTransaction: true,
    },
    "asc",
    maxTxs,
  )) {
    candidateTxHashes.push(rec.txHash as Hex);
    if (candidateTxHashes.length >= maxTxs) {
      break;
    }
  }

  if (candidateTxHashes.length === 0) {
    return undefined;
  }

  const seenPrevTx = new Map<string, ccc.Transaction | undefined>();

  for (const txHash of candidateTxHashes) {
    const txRes = await client.getTransactionNoCache(txHash);
    const tx = txRes?.transaction;
    if (!tx) {
      continue;
    }

    // 1. Scan outputs[].lock first (0 extra RPCs).
    for (const out of tx.outputs) {
      if (out.lock.hash().toLowerCase() === targetHash) {
        cache?.set(targetHash, out.lock);
        return out.lock;
      }
    }

    // 2. Resolve up to `maxInputs` inputs[].previousOutput via getTransactionNoCache.
    const inputsToScan = Math.min(tx.inputs.length, maxInputs);
    for (let i = 0; i < inputsToScan; i++) {
      const inp = tx.inputs[i];
      if (!inp) continue;
      const prevHash = inp.previousOutput.txHash as Hex;
      let prevTx = seenPrevTx.get(prevHash);
      if (!seenPrevTx.has(prevHash)) {
        const prevRes = await client.getTransactionNoCache(prevHash);
        prevTx = prevRes?.transaction;
        seenPrevTx.set(prevHash, prevTx);
      }
      const prevOut = prevTx?.outputs[Number(inp.previousOutput.index)];
      if (prevOut && prevOut.lock.hash().toLowerCase() === targetHash) {
        cache?.set(targetHash, prevOut.lock);
        return prevOut.lock;
      }
    }
  }

  return undefined;
}

/**
 * BP-6: Permissionless `close` of a depleted vault after 1 full period (`since = periodSince`),
 * refunding 100% of CKB (and any remaining xUDT tokens) to `ownerLock`.
 */
export async function close(
  closerSigner: ccc.Signer,
  params: CloseParams,
): Promise<CloseResult> {
  const client = closerSigner.client;
  const config = decodeVaultConfig(params.vaultCell.cellOutput.lock.args);
  decodePeriodSince(config.periodSince);

  let ownerLock: ccc.Script | undefined;
  if (params.ownerLock) {
    ownerLock = ccc.Script.from(params.ownerLock);
    if (ownerLock.hash().toLowerCase() !== config.ownerLockHash.toLowerCase()) {
      throw new AutopayValidationError(
        "OWNER_LOCK_HASH_MISMATCH",
        `Provided ownerLock hash (${ownerLock.hash()}) does not match VaultConfig.ownerLockHash (${config.ownerLockHash})`,
      );
    }
  } else {
    ownerLock = await resolveOwnerLockPreimage(
      client,
      params.vaultCell.cellOutput.lock,
      config.ownerLockHash,
      params.ownerLockCache,
    );
  }

  if (!ownerLock) {
    throw new OwnerPreimageNotFoundError(
      config.ownerLockHash,
      params.vaultCell.cellOutput.lock.hash() as Hex,
    );
  }

  const closerLock = (await closerSigner.getRecommendedAddressObj()).script;
  if (closerLock.eq(ownerLock)) {
    throw new AutopayValidationError(
      "CLOSER_EQUALS_OWNER",
      "Permissionless close() must not be signed by ownerLock (would trigger Owner Mode); use cancel() for owner withdrawals",
    );
  }

  const feeRate = params.feeRate ?? DEFAULT_FEE_RATE;
  const maxFeeRate = params.maxFeeRate ?? DEFAULT_MAX_FEE_RATE;
  const inCap = params.vaultCell.cellOutput.capacity;
  const tokenType = params.vaultCell.cellOutput.type;

  let tx: ccc.Transaction;
  if (tokenType == null) {
    const occupied = occupiedCapacityShannons(
      params.vaultCell.cellOutput,
      ccc.bytesFrom(params.vaultCell.outputData).length,
    );
    const freeBalance = inCap > occupied ? inCap - occupied : 0n;
    if (freeBalance >= config.amount) {
      throw new AutopayValidationError(
        "BALANCE_SUFFICIENT",
        `CKB vault free balance (${freeBalance.toString()}) is still >= amount (${config.amount.toString()}); vault cannot be closed yet`,
      );
    }

    tx = ccc.Transaction.from({
      inputs: [toCellInputLike(params.vaultCell, config.periodSince)],
      outputs: [
        {
          lock: ownerLock,
          capacity: inCap,
        },
      ],
      outputsData: ["0x"],
    });
  } else {
    const dataBytes = ccc.bytesFrom(params.vaultCell.outputData);
    if (dataBytes.length < 16) {
      throw new AutopayValidationError(
        "INVALID_VAULT_UDT_DATA",
        `xUDT vault cell data must be >= 16 bytes for close, got ${dataBytes.length}`,
      );
    }
    const inTokens = ccc.numFromBytes(dataBytes.slice(0, 16));
    if (inTokens >= config.amount) {
      throw new AutopayValidationError(
        "BALANCE_SUFFICIENT",
        `xUDT vault balance (${inTokens.toString()}) is still >= amount (${config.amount.toString()}); vault cannot be closed yet`,
      );
    }

    if (inTokens === 0n) {
      // 0-token xUDT vault refunds clean plain CKB (no junk 0-token xUDT cell).
      tx = ccc.Transaction.from({
        inputs: [toCellInputLike(params.vaultCell, config.periodSince)],
        outputs: [
          {
            lock: ownerLock,
            capacity: inCap,
          },
        ],
        outputsData: ["0x"],
      });
    } else {
      // Remaining tokens > 0: clean 16B xUDT refund output to ownerLock.
      tx = ccc.Transaction.from({
        inputs: [toCellInputLike(params.vaultCell, config.periodSince)],
        outputs: [
          {
            lock: ownerLock,
            type: tokenType,
            capacity: inCap,
          },
        ],
        outputsData: [ccc.numLeToBytes(inTokens, 16)],
      });
    }
    await tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.XUdt);
  }

  tx.addCellDeps(params.vaultCodeCellDep);
  await tx.completeInputsByCapacity(closerSigner);
  await tx.completeFeeBy(closerSigner, feeRate, undefined, { maxFeeRate });

  const { txHash, tx: finalTx } = await signAndOptionallySend(closerSigner, tx, params);
  return {
    txHash,
    tx: finalTx,
    ownerLock,
  };
}

/**
 * List all live vaults paying `offer.providerLock` via raw JSON-RPC `get_cells`
 * (preserving `blockNumber` and bypassing `ClientCacheMemory`).
 * Applies strict client-side filtering for exact token `T` (in xUDT mode) or `type == null` (CKB mode),
 * and decodes valid 88-byte `VaultConfig`s matching `providerLockHash`.
 */
export async function* listVaultsByProvider(
  client: ccc.Client,
  offer: VaultOffer,
  opts?: { matchOfferTerms?: boolean; pageSize?: number },
): AsyncGenerator<VaultCellInfo> {
  const providerLock = ccc.Script.from(offer.providerLock);
  const providerLockHash = providerLock.hash() as Hex;
  const expectedToken = offer.tokenType != null ? ccc.Script.from(offer.tokenType) : null;
  const expectedPeriodSince = encodePeriodSince(offer.periodBlocks);
  const matchOfferTerms = opts?.matchOfferTerms ?? false;
  const pageSize = opts?.pageSize ?? 100;

  let cursor: string | undefined;
  while (true) {
    const page = await getCellsRaw(
      client,
      {
        script: {
          codeHash: offer.vaultCodeHash,
          hashType: offer.vaultHashType,
          args: providerLockHash,
        },
        scriptType: "lock",
        scriptSearchMode: "prefix",
        ...(expectedToken ? { filter: { script: expectedToken } } : {}),
        withData: true,
      },
      "asc",
      pageSize,
      cursor,
    );

    for (const rec of page.cells) {
      // Exact asset mode filter (indexer filter.script is prefix-only!).
      if (expectedToken) {
        if (!rec.cell.cellOutput.type || !rec.cell.cellOutput.type.eq(expectedToken)) {
          continue;
        }
      } else if (rec.cell.cellOutput.type != null) {
        continue;
      }

      let config: VaultConfig;
      try {
        config = decodeVaultConfig(rec.cell.cellOutput.lock.args);
      } catch {
        continue;
      }

      if (config.providerLockHash.toLowerCase() !== providerLockHash.toLowerCase()) {
        continue;
      }
      if (
        matchOfferTerms &&
        (config.amount !== offer.amount || config.periodSince !== expectedPeriodSince)
      ) {
        continue;
      }

      yield {
        cell: rec.cell,
        blockNumber: rec.blockNumber,
        txIndex: rec.txIndex,
        config,
      };
    }

    if (page.cells.length < pageSize || !page.lastCursor || page.lastCursor === "0x") {
      break;
    }
    cursor = page.lastCursor;
  }
}

/**
 * List all live vaults owned by `ownerLockHash` via raw JSON-RPC `get_cells`
 * (scans by `vaultScriptPrefix` `args: "0x"` and filters client-side by `config.ownerLockHash`).
 */
export async function* listVaultsByOwner(
  client: ccc.Client,
  vaultScriptPrefix: Pick<ccc.ScriptLike, "codeHash" | "hashType">,
  ownerLockHash: Hex,
  opts?: { pageSize?: number },
): AsyncGenerator<VaultCellInfo> {
  const targetOwnerHash = ownerLockHash.toLowerCase();
  const pageSize = opts?.pageSize ?? 100;

  let cursor: string | undefined;
  while (true) {
    const page = await getCellsRaw(
      client,
      {
        script: {
          codeHash: vaultScriptPrefix.codeHash,
          hashType: vaultScriptPrefix.hashType,
          args: "0x",
        },
        scriptType: "lock",
        scriptSearchMode: "prefix",
        withData: true,
      },
      "asc",
      pageSize,
      cursor,
    );

    for (const rec of page.cells) {
      let config: VaultConfig;
      try {
        config = decodeVaultConfig(rec.cell.cellOutput.lock.args);
      } catch {
        continue;
      }
      if (config.ownerLockHash.toLowerCase() !== targetOwnerHash) {
        continue;
      }
      yield {
        cell: rec.cell,
        blockNumber: rec.blockNumber,
        txIndex: rec.txIndex,
        config,
      };
    }

    if (page.cells.length < pageSize || !page.lastCursor || page.lastCursor === "0x") {
      break;
    }
    cursor = page.lastCursor;
  }
}

/**
 * Issue a standard 36-byte xUDT token (`issuerLockHash || 0x00000000`) to `issuerSigner`,
 * matching `week-4/src/xudt/lib.ts`.
 */
export async function issueXudtToken(
  issuerSigner: ccc.Signer,
  amount: bigint,
  opts?: TxBuildOptions,
): Promise<{ txHash: Hex; tx: ccc.Transaction; tokenType: ccc.Script }> {
  if (amount <= 0n) {
    throw new AutopayValidationError("INVALID_ISSUE_AMOUNT", "issueXudtToken amount must be > 0");
  }
  const client = issuerSigner.client;
  const issuerLock = (await issuerSigner.getRecommendedAddressObj()).script;
  const xudtArgs = `${issuerLock.hash()}00000000` as Hex;
  const tokenType = await ccc.Script.fromKnownScript(client, ccc.KnownScript.XUdt, xudtArgs);

  const tx = ccc.Transaction.from({
    outputs: [{ lock: issuerLock, type: tokenType }],
    outputsData: [ccc.numLeToBytes(amount, 16)],
  });

  await tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.XUdt);
  await tx.completeInputsByCapacity(issuerSigner);

  const feeRate = opts?.feeRate ?? DEFAULT_FEE_RATE;
  const maxFeeRate = opts?.maxFeeRate ?? DEFAULT_MAX_FEE_RATE;
  await tx.completeFeeChangeToLock(issuerSigner, issuerLock, feeRate, undefined, { maxFeeRate });

  const { txHash, tx: finalTx } = await signAndOptionallySend(issuerSigner, tx, opts);
  return { txHash, tx: finalTx, tokenType };
}
