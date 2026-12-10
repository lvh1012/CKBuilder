import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ccc } from "@ckb-ccc/core";
import {
  RESCUE_CLI_HELP,
  parseRescueArgs,
  runRescueCli,
} from "../dist/rescue-cli.js";
import {
  MockCkbChain,
  MockCkbClient,
  SHANNONS,
  TEST_PRIVKEYS,
  makeVaultLock,
  startMockRpcServer,
} from "./helpers/mock-ckb.mjs";

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const RESCUE_CLI_BIN = path.resolve(THIS_DIR, "../dist/rescue-cli.js");

describe("6. autopay-rescue CLI unit & subprocess tests (Decision 6)", () => {
  it("--help documents >= 1 live plain-CKB cell prerequisite and never accepting --privkey", async () => {
    assert.match(RESCUE_CLI_HELP, /at least 1 live plain-CKB cell/i);
    assert.match(RESCUE_CLI_HELP, /61 CKB/);
    assert.match(RESCUE_CLI_HELP, /63 CKB/);
    assert.match(RESCUE_CLI_HELP, /no type script/i);
    assert.match(RESCUE_CLI_HELP, /empty cell data/i);
    assert.match(RESCUE_CLI_HELP, /NEVER accepted via --privkey/i);

    const logs = [];
    const res = await runRescueCli(["--help"], {}, { log: (m) => logs.push(m), error: () => {} });
    assert.equal(res.rescuedCount, 0);
    assert.equal(logs.length, 1);
    assert.equal(logs[0], RESCUE_CLI_HELP);

    // Real subprocess invocation of dist/rescue-cli.js --help
    const { stdout } = await execFileAsync(process.execPath, [RESCUE_CLI_BIN, "--help"]);
    assert.match(stdout, /at least 1 live plain-CKB cell/i);
    assert.match(stdout, /OWNER_PRIVKEY/);
    assert.match(stdout, /--privkey-file/);
  });

  it("rejects --privkey and --privkey=<val> on argv (security: never leak secret in process list)", async () => {
    assert.throws(
      () => parseRescueArgs(["--privkey", TEST_PRIVKEYS.owner]),
      /Refusing --privkey on command line/,
    );
    assert.throws(
      () => parseRescueArgs([`--privkey=${TEST_PRIVKEYS.owner}`]),
      /Refusing --privkey on command line/,
    );

    // Real subprocess must exit non-zero and refuse --privkey
    await assert.rejects(
      () => execFileAsync(process.execPath, [RESCUE_CLI_BIN, "--privkey", TEST_PRIVKEYS.owner]),
      (err) => err.code === 1 && /Refusing --privkey on command line/.test(err.stderr),
    );
  });

  it("validates CLI flags (missing key, invalid key, invalid outpoint, unknown arg, devnet without system-scripts)", async () => {
    assert.throws(() => parseRescueArgs(["--unknown-flag"]), /Unknown argument/);
    assert.throws(() => parseRescueArgs(["--outpoint", "not-a-valid-op"]), /Invalid --outpoint/);
    assert.throws(() => parseRescueArgs(["--network", "regtest"]), /Unsupported --network/);

    await assert.rejects(
      () => runRescueCli(["--dry-run"], {}, { log: () => {}, error: () => {} }),
      /No owner private key provided/,
    );
    await assert.rejects(
      () =>
        runRescueCli(["--dry-run"], { OWNER_PRIVKEY: "0x1234" }, { log: () => {}, error: () => {} }),
      /32-byte 0x-prefixed hex/,
    );
    await assert.rejects(
      () =>
        runRescueCli(
          ["--network", "devnet", "--dry-run"],
          { OWNER_PRIVKEY: TEST_PRIVKEYS.owner },
          { log: () => {}, error: () => {} },
        ),
      /--network devnet requires --system-scripts/,
    );
  });

  it("reads key from --privkey-file and OWNER_PRIVKEY cleanly in --dry-run (auto-discovery & explicit --outpoint, no broadcast)", async () => {
    const chain = new MockCkbChain();
    const refClient = new MockCkbClient(chain);
    const ownerSigner = new ccc.SignerCkbPrivateKey(refClient, TEST_PRIVKEYS.owner);
    const providerSigner = new ccc.SignerCkbPrivateKey(refClient, TEST_PRIVKEYS.provider);
    const ownerLock = (await ownerSigner.getRecommendedAddressObj()).script;
    const providerLock = (await providerSigner.getRecommendedAddressObj()).script;

    const vaultLock = makeVaultLock({
      providerLock,
      ownerLock,
      amount: 100n * SHANNONS,
      periodBlocks: 100n,
    });
    const vaultCell = chain.addCell({ capacity: 329n * SHANNONS, lock: vaultLock });
    chain.addTransaction(
      {
        outputs: [{ capacity: 329n * SHANNONS, lock: vaultLock }],
        outputsData: ["0x"],
      },
      { txHash: vaultCell.outPoint.txHash, status: "committed", blockNumber: 500n },
    );
    chain.addCell({ capacity: 100n * SHANNONS, lock: ownerLock });

    const rpc = await startMockRpcServer(chain);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "autopay-rescue-test-"));
    const keyFile = path.join(tmpDir, "owner.key");
    fs.writeFileSync(keyFile, `${TEST_PRIVKEYS.owner}\n`, { mode: 0o600 });

    try {
      // 1. --privkey-file with auto-discovery in --dry-run
      const logsFile = [];
      const resFile = await runRescueCli(
        ["--rpc", rpc.url, "--network", "testnet", "--privkey-file", keyFile, "--dry-run"],
        {},
        { log: (m) => logsFile.push(m), error: () => {} },
      );
      assert.equal(resFile.rescuedCount, 1);
      assert.match(resFile.txHash, /^0x[0-9a-f]{64}$/);
      assert.equal(chain.sentTransactions.length, 0, "--dry-run must NEVER broadcast");
      assert.ok(logsFile.some((l) => l.includes("[dry-run] Rescue tx built")));

      // 2. OWNER_PRIVKEY env var with explicit --outpoint in real subprocess --dry-run
      const outpointArg = `${vaultCell.outPoint.txHash}:${vaultCell.outPoint.index.toString()}`;
      const { stdout } = await execFileAsync(
        process.execPath,
        [
          RESCUE_CLI_BIN,
          "--rpc",
          rpc.url,
          "--network",
          "testnet",
          "--outpoint",
          outpointArg,
          "--dry-run",
        ],
        {
          env: {
            ...process.env,
            OWNER_PRIVKEY: TEST_PRIVKEYS.owner,
          },
        },
      );
      assert.match(stdout, /Rescuing 1 vault\(s\)/);
      assert.match(stdout, /\[dry-run\] Rescue tx built \(not broadcast\): txHash=0x[0-9a-f]{64}/);
      assert.equal(chain.sentTransactions.length, 0, "--dry-run subprocess must NEVER broadcast");
    } finally {
      await rpc.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("S7: rescue-cli validates --fee-rate > 0 and rejects spent (non-live) --outpoint via getCellLive", async () => {
    assert.throws(() => parseRescueArgs(["--fee-rate", "0"]), /fee-rate/i);
    assert.throws(() => parseRescueArgs(["--fee-rate", "-5"]), /fee-rate/i);
    assert.throws(() => parseRescueArgs(["--vault-dep-index", "-1"]), /vault-dep-index/i);

    const chain = new MockCkbChain();
    const refClient = new MockCkbClient(chain);
    const ownerSigner = new ccc.SignerCkbPrivateKey(refClient, TEST_PRIVKEYS.owner);
    const providerSigner = new ccc.SignerCkbPrivateKey(refClient, TEST_PRIVKEYS.provider);
    const ownerLock = (await ownerSigner.getRecommendedAddressObj()).script;
    const providerLock = (await providerSigner.getRecommendedAddressObj()).script;
    const vaultLock = makeVaultLock({
      providerLock,
      ownerLock,
      amount: 100n * SHANNONS,
      periodBlocks: 100n,
    });

    // Historical tx exists in get_transaction, but cell is NOT live in chain.cells (already spent!)
    const spentTx = chain.addTransaction(
      { outputs: [{ capacity: 329n * SHANNONS, lock: vaultLock }], outputsData: ["0x"] },
      { status: "committed", blockNumber: 400n },
    );
    chain.addCell({ capacity: 100n * SHANNONS, lock: ownerLock });

    const rpc = await startMockRpcServer(chain);
    try {
      await assert.rejects(
        () =>
          runRescueCli(
            [
              "--rpc",
              rpc.url,
              "--network",
              "testnet",
              "--outpoint",
              `${spentTx.txHash}:0`,
              "--dry-run",
            ],
            { OWNER_PRIVKEY: TEST_PRIVKEYS.owner },
            { log: () => {}, error: () => {} },
          ),
        /Live vault cell not found/,
      );
    } finally {
      await rpc.close();
    }
  });
});
