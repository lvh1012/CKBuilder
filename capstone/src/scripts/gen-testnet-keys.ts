#!/usr/bin/env tsx
/**
 * Local utility to generate isolated CKB Pudge Testnet keys & HMAC secret
 * for deploying Demo API (Render Free) + Keeper (GitHub Actions) + Web UI (Vercel Free).
 *
 * SECURITY: Run ONLY on your local machine. NEVER commit generated keys to Git!
 */
import crypto from "node:crypto";
import { ccc } from "@ckb-ccc/core";

function randomPrivateKey(): `0x${string}` {
  return `0x${crypto.randomBytes(32).toString("hex")}`;
}

async function main(): Promise<void> {
  const client = new ccc.ClientPublicTestnet();

  const providerPrivKey = randomPrivateKey();
  let feePrivKey = randomPrivateKey();
  while (feePrivKey === providerPrivKey) {
    feePrivKey = randomPrivateKey();
  }

  const providerSigner = new ccc.SignerCkbPrivateKey(client, providerPrivKey);
  const feeSigner = new ccc.SignerCkbPrivateKey(client, feePrivKey);

  const providerAddrObj = await providerSigner.getRecommendedAddressObj();
  const feeAddrObj = await feeSigner.getRecommendedAddressObj();

  if (providerAddrObj.script.hash() === feeAddrObj.script.hash()) {
    throw new Error("Generated identical provider and fee locks; re-run.");
  }

  const hmacSecret = crypto.randomBytes(32).toString("hex");

  console.log("=== CKB Autopay Vault — Testnet Deployment Key Bootstrap ===");
  console.log("WARNING: Store these secrets ONLY in Render / GitHub Secrets. NEVER commit to Git!\n");

  console.log("--- 1. Fund FEE_ADDRESS from Pudge Testnet Faucet (https://faucet.nervos.org/) ---");
  console.log(`FEE_ADDRESS        = ${feeAddrObj.toString()}`);
  console.log(`FEE_LOCK_HASH      = ${feeAddrObj.script.hash()}`);
  console.log("(Recommended: fund at least 500–2,000 CKB for Keeper fees & close/fallback reserve)\n");

  console.log("--- 2. Provider Receiving Address (Dedicated to Autopay; != FEE_ADDRESS) ---");
  console.log(`PROVIDER_ADDRESS   = ${providerAddrObj.toString()}`);
  console.log(`PROVIDER_LOCK_HASH = ${providerAddrObj.script.hash()}\n`);

  console.log("--- 3. Render Environment Variables (Demo API) ---");
  console.log(`PROVIDER_ADDRESS=${providerAddrObj.toString()}`);
  console.log(`DEMO_API_HMAC_SECRET=${hmacSecret}   # (or let render.yaml generateValue: true)`);
  console.log("# Also set DEMO_API_ORIGIN=https://<your-render-service>.onrender.com");
  console.log("# Also set DEMO_API_CORS_ORIGINS=https://<your-vercel-app>.vercel.app\n");

  console.log("--- 4. GitHub Repository Secrets (Keeper Cron) ---");
  console.log(`FEE_PRIVKEY=${feePrivKey}`);
  console.log(`PROVIDER_ADDRESS=${providerAddrObj.toString()}`);
  console.log(`# Optional (ONLY if enabling xUDT 2-signer Variant A merge):`);
  console.log(`# PROVIDER_PRIVKEY=${providerPrivKey}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
