# Pylon NFT Launchpad

A creator launchpad for Parano1d (`v2.1.0`) NFT collections powered by Pylon RPC and the native `parano1d-media` service (`https://tradedata.parano1d.org/`).

## Creator Workflow

1. **Studio** — Design layered artwork in Freehand or Pixel mode and organize trait categories, weights, and exclusion rules.
2. **Generate** — Assemble deterministic editions, validate PNG constraints (`<= 4 MiB`, `<= 512x512` collection / token, `<= 2048x2048` NFT), and build canonical Parano1d media manifests (`<= 8,192 B`) with real BLAKE3 digests computed client-side.
3. **Launch** — Prepare native operations via Pylon RPC, prove authorizations client-side in the browser Web Worker (`parano1d-prover-wasm`), submit `create_collection`, batched `mint_nfts` (`<= 128` per batch), and optional `list_nft` transactions, construct confirmation receipts locally via `buildReceipt`, publish canonical manifests and PNGs to `parano1d-media` (`POST /publish`), and hand off live listings to Noidium (`https://noidium.com/#/nfts`).

## Workspace Layout

- `packages/shared` (`@pylon-launchpad/shared`) — Protocol constants, shared API/domain types, PNG & canonical manifest validators, strict `parano1d-media` publish payload validation, and HTTP-status-gated RPC error classification.
- `apps/server` (`@pylon-launchpad/server`) — Hono proxy server keeping `PYLON_API_KEY` strictly server-side (`/api/health`, `/api/rpc`, `/api/media/publish`, `/api/media/metadata/:hash`, `/api/media/images/:hash`) with cryptographic BLAKE3 parity verification before forwarding to `parano1d-media`.
- `apps/web` (`@pylon-launchpad/web`) — Svelte 5 + Vite creator UI hosting the lazy `parano1d-prover-wasm` Web Worker (proving, hashing, and `buildReceipt` construction).

## Security Boundaries

- **Server-only secrets**: `PYLON_API_KEY` lives only in `.env` and is read exclusively by `apps/server`. None of these variables may be prefixed with `VITE_` or sent to the browser.
- **Client-only proving**: Wallet secrets and spend proofs stay strictly inside the browser Web Worker via `parano1d-prover-wasm` and are never sent to `apps/server` or persisted in `localStorage`.
- **Media verification**: `apps/server` enforces strict schema-1 `parano1d-media` payloads (`deny_unknown_fields`, body cap `10_518_528` B), PNG magic/IHDR dimensions (`512` collection/token, `2048` NFT), domain-separated BLAKE3 parity for `metadata_hash` and `image.hash`, fixed `Content-Length`, `redirect: "manual"`, and `nosniff` + `default-src 'none'` CSP headers on proxied media reads.

## Local Setup

```bash
pnpm install
cp .env.example .env
# Fill in PYLON_API_KEY (and optional PARANO1D_MEDIA_URL override) in .env
pnpm dev
```

## Verification

```bash
pnpm typecheck
pnpm test
pnpm build
pnpm test:e2e
```
