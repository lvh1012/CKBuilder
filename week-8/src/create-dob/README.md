# Create & View Digital Objects

This is a simple dApp example to show how to create and view digital objects on the CKB blockchain. Read the step-by-step [tutorial](https://docs.nervos.org/docs/dapp/create-dob) to understand how it works and how to run it.

Run `npm install` and `npm start` from this example directory with `offckb node` running in another terminal. The app defaults to Devnet when `NETWORK` is unset. To switch to Testnet, stop the app and run `npm run start:testnet`. Use a separate Testnet-only account funded with test CKB.

`npm start` refreshes the Devnet section of `system-scripts.json` from your local OffCKB setup before launching the app. If the export fails or the result is missing required scripts, startup stops without replacing the existing configuration. This refresh does not reset the blockchain. Testnet startup skips this refresh. You can also run `npm run sync:devnet` separately, and `npm test` to check synchronization behavior.

---

## Week 8 copy: changes against upstream

Copied from [docs.nervos.org/examples/dApp/create-dob](https://github.com/nervosnetwork/docs.nervos.org/tree/develop/examples/dApp/create-dob) (develop branch, 2026-12-19). Only the UI and `createSporeDOB` changed; the Spore logic is the upstream code.

- `index.tsx`: on testnet the private key field is `type="password"` and empty by default (devnet keeps the public OffCKB account #0), so a key does not end up in a screenshot; the key is accepted only when it is complete (no `alert` on every keystroke); the page shows the network, the **Spore ID**, an Explorer link (testnet), and the content type and size of the cell it reads back.
- `lib.ts`: `createSporeDOB(privkey, content, contentType = "image/jpeg")` takes the content type (the upstream hard-codes `image/jpeg`) and returns the `sporeId` (the `args` of the Spore Type Script).
- `index.html`: page title.
- `assets/week8-dob.svg`: a 773-byte sample image. **Every byte of content costs 1 CKB of locked capacity** (this SVG: 937 CKB), so keep images tiny.

Run: `npm install`, then `offckb node` in another terminal and `npm start` (devnet), or `npm run start:testnet`.
