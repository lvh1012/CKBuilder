# udt-e2e

Week 7: call the Type-ID-deployed `simple-udt` Script (Week 6 / [ckb-udt-v2](../ckb-udt-v2/)) from CCC, with a React page and a CLI that share [lib.ts](lib.ts), plus a Nervos DAO script.
Based on the Parcel + React skeleton of the Week 4 [xudt](../../../week-4/src/xudt/) tutorial.

```bash
npm install
npm test            # 4 unit tests (amount layout, token Type Script, NETWORK parsing)
npm run lint        # tsc --noEmit

# 1) deploy (from this folder; the binary is the Week 6 build, v1). Key file is git-ignored.
offckb deploy --network testnet --type-id \
  --target ../../../week-6/src/ckb-udt/build/release/simple-udt \
  --output ./deployment --privkey-file ./.privkey

# 2) the page (reads deployment/scripts.json) and the CLI
npm run start:testnet                       # http://localhost:1234
NETWORK=testnet npm run udt -- show         # deployment, token Type Script, Type ID check
NETWORK=testnet npm run udt -- mint 1000
NETWORK=testnet npm run udt -- transfer <ckt1... address> 300
NETWORK=testnet npm run udt -- balance

# 3) upgrade to v2: same artifact name, same --output folder, new binary
offckb deploy --network testnet --type-id \
  --target ../ckb-udt-v2/build/release/simple-udt \
  --output ./deployment --privkey-file ./.privkey

# 4) Nervos DAO
NETWORK=testnet npm run dao -- deposit 200
NETWORK=testnet npm run dao -- status
NETWORK=testnet npm run dao -- withdraw     # phase 1
NETWORK=testnet npm run dao -- claim        # phase 2, only after 180 epochs (~30 days)
```

`NETWORK` defaults to `devnet` (OffCKB RPC proxy `http://127.0.0.1:28114`); `CKB_RPC_URL` overrides the RPC.
`deployment/` holds only public data (OutPoints, hashes); `.privkey` and `.env` must never be committed.

How it fits together:

| File | Role |
|------|------|
| [ccc-client.ts](ccc-client.ts) | CCC client per network; devnet system scripts from [system-scripts.json](system-scripts.json) |
| [lib.ts](lib.ts) | `udtTypeScript` (codeHash + `type` + owner lock hash as args), `mint`, `transfer`, `udtBalance` |
| [index.tsx](index.tsx) | the page: deployment info, account, mint, transfer, last tx with cycles |
| [scripts/udt-cli.ts](scripts/udt-cli.ts) | same operations from the terminal, and the Type ID check |
| [scripts/dao-cli.ts](scripts/dao-cli.ts) | `deposit`, `status`, `withdraw`, `claim` with CCC's `addNervosDao*` helpers |
