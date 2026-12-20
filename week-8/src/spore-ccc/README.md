# spore-ccc

Week 8: the Spore protocol with CCC (`@ckb-ccc/spore`) instead of the Lumos-based `@spore-sdk/core` of the official tutorial (`../create-dob`).

```bash
npm install
npm test                                        # hand-written Molecule decoder vs CCC's codec
npm run lint

# devnet (OffCKB node running, default; account #0 is used when no key is given)
npm run spore -- cluster "Week 8" "my first cluster"
npm run spore -- mint ../create-dob/assets/week8-dob.svg [--cluster <cluster id>] [--type <mime>]
npm run spore -- show <spore id>                # decode by hand + Spore ID check + capacity breakdown
npm run spore -- list
npm run spore -- transfer <spore id> <address>
npm run spore -- tamper <spore id>              # change the content in a transfer: the Type Script rejects it (error 61)
npm run spore -- melt <spore id>                # destroy the Spore, get its CKB back

# testnet: put the key in ./.privkey (git-ignored), then
NETWORK=testnet npm run spore -- ckb
```

Notes

- `system-scripts.json` is the devnet slice of `offckb system-scripts --network devnet --export-style ccc`. CCC resolves Spore deployments by address prefix and a devnet client has the testnet prefix, so `ccc-client.ts` overwrites the V2 entries of CCC's (shallow-frozen) testnet registry with the devnet deployment, on devnet only.
- On testnet the tool also knows the **V2 preview** build that the official tutorial mints (`code_hash 0x5e063b4c…`), because CCC's registry (V2 `0x685a6021…`, V1 `0xbbad1263…`, DID) does not list it.
- `mint --type "image/svg+xml;immortal=true"` makes an immortal Spore: `melt` is then rejected with error 65. Do not do this on testnet, the CKB would be locked for good.
