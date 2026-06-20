# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A stdio **MCP server** that wraps the entire **Etsy Open API v3** (103 operations),
written in TypeScript against the official `@modelcontextprotocol/sdk`. The whole tool surface
is *generated from the spec at startup* — `3.0.0.json` is the source of truth, not the code, so
the operation list, parameters, scopes, and body schemas stay in sync by re-reading the spec.

Published to npm as [`etsy-api`](https://www.npmjs.com/package/etsy-api); MCP hosts launch it
on demand with `npx -y etsy-api` (the `bin` is `dist/index.js`). Source lives at
`github.com/groundmuffin/etsy-api` (`master`).

## Commands

```bash
npm install            # also runs `tsc` via the `prepare` script
npm run build          # tsc -> dist/
npm run dev            # tsc --watch
npm start              # node dist/index.js (needs ETSY_API_KEY in env)

# Live smoke test against the real API (loads .env, never prints credentials):
node scripts/live-test.mjs                      # defaults to getMe
node scripts/live-test.mjs getShop shop_id=14440875
node scripts/live-test.mjs <operationId> key=value key=value...

# Publish a new release to npm (npm publish runs prepublishOnly = build + test first):
npm version patch          # bump version, commit, tag
npm publish --otp=<code>   # npm requires a 2FA one-time code to publish
```

There is no unit-test suite or linter configured. `scripts/live-test.mjs` is the only test
harness and it hits the network — it reads `.env` (gitignored) at the project root. Build to
`dist/` first; the script imports the compiled `dist/*.js`, not the TypeScript sources.

## Architecture

The flow is: spec → catalog (in-memory `Operation[]`) → tools (search + execute) → validate → HTTP client.

- **`src/catalog.ts`** — `loadCatalog()` parses `3.0.0.json` once (cached) into a flat
  `Operation[]` + `byId` map. It resolves `$ref`s (`deref`, with a cycle guard), reads each
  operation's *own* `security` block to collect OAuth2 `scopes` / `requiresOAuth`, splits
  parameters into path/query, and extracts request-body fields plus the body content type. It
  also stores the **fully-resolved JSON Schema** per parameter (`ParamInfo.schema`) and for the
  request body (`Operation.bodySchema`) via `resolveSchema`, which deep-inlines every `$ref`
  (cycle → accept-any), translates OpenAPI-3.0-isms (`nullable` → `"null"` type union, drops
  `x-`/annotation keywords), and strips `format: binary` (file) properties from the body schema.
  These are what the validator compiles. The spec is located relative to the compiled file:
  `dist/catalog.js` → `../3.0.0.json`, so the spec must ship alongside `dist/` (it's in
  `package.json` `files`).
- **`src/tools.ts`** — registers exactly **two generic tools** that cover all 103 operations:
  `etsy_search_actions` (ranked keyword search over operationId/summary/path/tags) and
  `etsy_execute_action` (run any operationId with a *flat* `params` object). Plus a `PROMOTED`
  list of ~8 operations exposed as first-class named tools (`etsy_get_me`, `etsy_get_shop`, …)
  with real typed input schemas, so common tasks skip the search step. To promote another
  operation, add `{ id, tool }` to `PROMOTED`.
- **`src/validate.ts`** — `RequestValidator` does **pre-flight schema validation** so every
  generated request is guaranteed to conform to the OpenAPI definition before it's sent. It
  compiles the catalog's resolved schemas with Ajv (`coerceTypes` on — form/query values travel
  as strings; `strict:false` — tolerate leftover OpenAPI keywords) and, per call: rejects
  **unknown** params/body keys (strict), enforces **required** path/query params and body fields,
  and validates every value (types, enums, ranges, patterns, nested shapes). Validators are
  cached per operation/param. Returns a list of human-readable violations; empty = conforms.
- **`src/http.ts`** — `EtsyClient.execute(op, params)`. **First runs `validator.validate`; any
  violation blocks the request** and returns `{ status: 0, ok: false, data: { validationErrors } }`
  without touching the network. Otherwise `routeParams` buckets the flat params into
  path/query/body by matching the operation's declared param names (**anything not a known
  path/query param becomes a body field** — the validator has already rejected genuinely unknown
  keys). Builds the body per content type (`x-www-form-urlencoded` is Etsy's default for writes,
  `application/json`, or `multipart/form-data`). On a `401` it attempts a single
  refresh-token-and-retry.
- **`src/config.ts`** — env → `Config`. `clientId` (used for OAuth refresh) is derived as the
  part of `ETSY_API_KEY` before any `:`.
- **`src/index.ts`** — wires config + catalog + client into `McpServer` over stdio. Logs to
  **stderr** only (stdout is the MCP channel).

## Conventions that matter when editing

- **Don't hardcode operation behavior.** Tools and request building are driven entirely by the
  parsed catalog. Updating the API = drop in a new `3.0.0.json` and rebuild; do not duplicate
  spec facts (scopes, params, paths) in code.
- **Per-operation security, not a global default.** 32 operations need only `ETSY_API_KEY`
  (the `x-api-key` header); 71 need a user OAuth bearer token with that operation's specific
  scope. The `x-api-key` header is always sent; the `Authorization: Bearer` header is added when
  a token is present. Honor `op.requiresOAuth` / `op.scopes` rather than assuming.
- **Multipart uploads** take a local `file_path`; the binary field name is read from the spec's
  `format: binary` field (falls back to `image`).
- **stdout is sacred** — never `console.log` from server code; use `console.error`.

## Credentials (runtime)

Passed via the MCP host's `env` block (or `.env` for the live-test script):
`ETSY_API_KEY` (required, the app keystring), `ETSY_ACCESS_TOKEN` (OAuth, expires ~1h),
`ETSY_REFRESH_TOKEN` (optional; enables silent auto-refresh, lasts ~90 days). The interactive
OAuth authorization-code + PKCE login is **not** implemented — tokens are supplied externally.

## The spec: `3.0.0.json`

~896 KB OpenAPI 3.0.2 doc. 74 paths, 103 operations (61 GET, 16 POST, 13 DELETE, 12 PUT, 1
PATCH). Base URL `https://openapi.etsy.com`. `operationId` is present on every operation and is
the canonical tool name. Custom extensions: `x-tagGroups`, `x-resource-id`. To inspect it, use
`python3 -c "import json; ..."` or `jq` rather than reading the whole file into context.
