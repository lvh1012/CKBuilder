# Deploying CKB Autopay Vault on Free SaaS (Zero Credit Card) + CI-Gated CD

This guide deploys all three off-chain components against the immutable **Pudge Testnet** `data2` Lock Script (`codeHash = 0xdb1bfe434659ef18b6d923d83b33e6fb59e29b7453403113664fe229b1c4511e`, deploy tx `0xab0f1d378a29a2206c6ec4742f12a588f42d7998426b404c7a2204d5c240813b`, `output[0].type === null`) using **100% free tiers with no credit card required**:

| Component | Free SaaS Host | Packaging / Trigger | Secrets Isolation |
|---|---|---|---|
| **Web UI (`app/`)** | **Vercel Free** (`*.vercel.app`) | [app/vercel.json](app/vercel.json) (Next.js 16 + pnpm monorepo) | Public env only (`NEXT_PUBLIC_DEMO_API_URL`, `NEXT_PUBLIC_CKB_RPC_URL`) |
| **Demo API (`demo-api/`)** | **Render Free Web Service** (`*.onrender.com`) | Multi-stage [demo-api/Dockerfile](demo-api/Dockerfile) + root [render.yaml](../../render.yaml) (`autoDeploy: false`) | `DEMO_API_HMAC_SECRET` only (no private keys!) |
| **Keeper (`keeper/`)** | **GitHub Actions Cron** (`*/5 * * * *` + manual) | [.github/workflows/autopay-keeper.yml](../../.github/workflows/autopay-keeper.yml) (`keeper --once`) | `FEE_PRIVKEY` (+ optional `PROVIDER_PRIVKEY`) isolated in GitHub Secrets |
| **CI-Gated CD** | **GitHub Actions CD** | [.github/workflows/capstone-cd.yml](../../.github/workflows/capstone-cd.yml) | Runs `build + typecheck + test + docker build` gate before calling Render & Vercel Deploy Hooks + live `402`/CORS smoke tests |

---

## Step 1 — Generate Isolated Testnet Keys Locally

Run the local bootstrap utility from `capstone/src/`:

```bash
pnpm deploy:gen-keys
```

This generates two distinct Secp256k1 Pudge Testnet accounts (`FEE_ADDRESS != PROVIDER_ADDRESS`, required by Decision 7 so CKB-mode netting never fails) and a 32-byte `DEMO_API_HMAC_SECRET`:

1. **Fund `FEE_ADDRESS`** at [https://faucet.nervos.org/](https://faucet.nervos.org/) (recommended: `500–2,000 CKB` for Keeper gas and close/fallback reserves).
2. Keep `PROVIDER_ADDRESS` dedicated exclusively to Autopay Vault (Decision 3 / Threat `T-03`).
3. **Never** commit generated private keys to Git.

---

## Step 2 — Deploy Demo API (`demo-api/`) on Render Free (1-Click Blueprint)

1. Sign in to [https://render.com/](https://render.com/) with GitHub (no credit card required for Free Web Services).
2. Click **New → Blueprint**, select your `CKBuilder` repository. Render reads [render.yaml](../../render.yaml) automatically:
   - Builds the multi-stage Docker image ([demo-api/Dockerfile](demo-api/Dockerfile), pinned to **Node 22 + pnpm 12.21.0**).
   - Auto-generates `DEMO_API_HMAC_SECRET` (`>= 32B`).
   - Configures CKB mode defaults: `OFFER_AMOUNT=6100000000` (61 CKB), `OFFER_PERIOD_BLOCKS=100` (~13 min), **`GRACE_BLOCKS=75`** (~10 min — covers GitHub Actions 5-min cron jitter + `ProposalWindow(2, 10)`).
   - Sets `autoDeploy: false` so broken pushes never deploy directly (CD triggers deploys only after CI passes).
3. When prompted for `sync: false` variables in Render:
   - `PROVIDER_ADDRESS`: paste your generated `PROVIDER_ADDRESS` from Step 1.
   - `DEMO_API_ORIGIN`: temporarily enter `https://ckb-autopay-demo-api.onrender.com` (then verify/update to the exact Render URL assigned after creation!).
   - `DEMO_API_CORS_ORIGINS`: temporarily enter `http://localhost:3000` (you will update this to your Vercel `https://<app>.vercel.app` URL in Step 4).
4. In Render Service **Settings → Deploy Hook**, copy the **Deploy Hook URL** (`RENDER_DEPLOY_HOOK_URL`) for Step 5.

> **Note on Render Free Cold-Start:** Free Web Services sleep after 15 minutes of inactivity and take ~30–50 seconds to wake up. The Web UI (`AutopayDashboard.tsx`) automatically detects cold starts, shows a waking-up notice, and retries transient `502/503/504` responses.

---

## Step 3 — Deploy Web UI (`app/`) on Vercel Free

1. Sign in to [https://vercel.com/](https://vercel.com/) with GitHub (Hobby / Free tier, no credit card required).
2. Click **Add New → Project** and import your `CKBuilder` repository.
3. Set **Root Directory** to:
   ```text
   capstone/src/app
   ```
   Vercel automatically picks up [capstone/src/app/vercel.json](app/vercel.json) (`pnpm install --frozen-lockfile`, builds `@autopay/sdk` then `@autopay/app`).
4. Add Environment Variable:
   - `NEXT_PUBLIC_DEMO_API_URL` = `https://<your-render-service>.onrender.com` (exact Render HTTPS origin from Step 2, no trailing slash).
   - `NEXT_PUBLIC_CKB_RPC_URL` = `https://testnet.ckbapp.dev/` (CKB Testnet JSON-RPC node for the wallet connector; when unset, CCC falls back to its default `testnet.ckb.dev`). It is inlined at build time, so redeploy after changing it.
5. *(Recommended for CI-gated CD)* In Vercel **Project Settings → Git**, turn off automatic production deploys (or set Ignored Build Step) so GitHub Actions CD controls production rollouts, then create a **Deploy Hook** in **Project Settings → Git → Deploy Hooks** (branch `main`) and copy the URL (`VERCEL_DEPLOY_HOOK_URL`).
6. Deploy and copy your live Vercel URL: `https://<your-app>.vercel.app`.

---

## Step 4 — Lock `DEMO_API_ORIGIN` & `DEMO_API_CORS_ORIGINS` on Render

Return to Render **Environment** for `ckb-autopay-demo-api` and confirm exact bare origins (no trailing slash, no `*`):

- `DEMO_API_ORIGIN` = `https://<your-render-service>.onrender.com`
- `DEMO_API_CORS_ORIGINS` = `https://<your-app>.vercel.app`

Click **Save & Deploy**, then verify:
```bash
curl -i https://<your-render-service>.onrender.com/health
curl -i https://<your-render-service>.onrender.com/premium
```
You should see `HTTP 200 {"status":"ok",...}` on `/health` and `HTTP 402` with `Cache-Control: no-store` + JSON `offer` & `challenge.nonce` on `/premium`.

---

## Step 5 — Configure GitHub Actions Secrets & Variables (Keeper + CI-Gated CD)

In your GitHub repository → **Settings → Secrets and variables → Actions**:

### Repository Secrets (sensitive)
| Secret | Required For | Value |
|---|---|---|
| `FEE_PRIVKEY` | Keeper Cron | Dedicated 32-byte `0x...` fee-payer private key from Step 1 (funded on Pudge Testnet) |
| `PROVIDER_ADDRESS` | Keeper Cron | Dedicated `ckt1...` provider address (`!= FEE_ADDRESS`) |
| `PROVIDER_PRIVKEY` | Optional (xUDT only) | Provider private key for Variant A 2-signer xUDT merging (leave unset in CKB mode) |
| `RENDER_DEPLOY_HOOK_URL` | CI-Gated CD | Render Deploy Hook URL from Step 2 |
| `VERCEL_DEPLOY_HOOK_URL` | CI-Gated CD | Vercel Deploy Hook URL from Step 3 |

### Repository Variables (non-sensitive)
| Variable | Required For | Value / Default |
|---|---|---|
| `KEEPER_ENABLED` | Keeper Cron & Post-Deploy CD | Set to `true` **after** `FEE_PRIVKEY` & `PROVIDER_ADDRESS` are saved (while unset/false, workflows skip cleanly with exit `0` and never spam failed emails!) |
| `DEMO_API_URL` | CD Post-Deploy Smoke Test | `https://<your-render-service>.onrender.com` |
| `WEB_UI_URL` | CD Post-Deploy Smoke Test & CORS check | `https://<your-app>.vercel.app` |
| `DEMO_API_HEALTH_URL` | Optional Keep-Alive (default off) | Leave **unset** to save Render's 750h/mo free quota; optionally set to `https://<your-render-service>.onrender.com/health` during demo/grading week to keep Render awake 24/7 (~720h/mo) |
| `OFFER_AMOUNT` | Optional override | Default `6100000000` (61 CKB) |
| `OFFER_PERIOD_BLOCKS` | Optional override | Default `100` |
| `TOKEN_TYPE_JSON` | Optional (xUDT mode) | Omit for CKB mode; set `{"codeHash":"0x25c29dc3...","hashType":"type","args":"0x..."}` for xUDT mode |

---

## Step 6 — Trigger & Verify Live Operations

1. **Manual Keeper Poll (for instant live demos)**:
   - Open GitHub **Actions → Autopay Keeper (Cron) → Run workflow** (`workflow_dispatch`) to execute an immediate `node keeper/dist/cli.js --once` cycle without waiting for the 5-minute cron tick.
2. **Verify CI-Gated CD**:
   - Push to `main` (or trigger **Actions → Capstone CD → Run workflow**).
   - Confirm `gate` passes (`build` + `typecheck` + `test` + `docker build`), followed by `deploy-render` (with live `GET /health`, `GET /premium` `402` + `Cache-Control: no-store`, and `OPTIONS /premium` CORS checks), `deploy-vercel` (`HTTP 200`), and `post-deploy-keeper-smoke`.
3. **Switching from CKB Mode to xUDT Mode**:
   - Set `TOKEN_TYPE_JSON` and `OFFER_AMOUNT` identically in **Render Environment** and **GitHub Variables** (plus optional `PROVIDER_PRIVKEY` in GitHub Secrets for 0-CKB Variant A 2-signer merging).
   - For the Week 11 verified 18-decimal test xUDT token on Pudge Testnet:
     ```json
     {"codeHash":"0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb","hashType":"type","args":"0x864f0f2ee12d3efcaafbcae74414e75bfe196ba41cd3fb3157109393fd44c48800000000"}
     ```

---

## Local Docker Smoke Test

You can test the exact production Render Docker image locally before pushing:

```bash
cd capstone/src
docker build -f demo-api/Dockerfile -t autopay-demo-api:local .
docker run --rm -p 4020:4020 \
  -e NETWORK=testnet \
  -e PROVIDER_ADDRESS=ckt1... \
  -e OFFER_AMOUNT=6100000000 \
  -e OFFER_PERIOD_BLOCKS=100 \
  -e GRACE_BLOCKS=75 \
  -e DEMO_API_ORIGIN=http://localhost:4020 \
  -e DEMO_API_CORS_ORIGINS=http://localhost:3000 \
  -e DEMO_API_HMAC_SECRET="$(openssl rand -hex 32)" \
  autopay-demo-api:local
```
