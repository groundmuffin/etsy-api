#!/usr/bin/env node
/**
 * Live smoke test against the real Etsy API.
 * Loads credentials from .env (never printing them) and calls a chosen operation.
 *
 *   node scripts/live-test.mjs            # runs getMe
 *   node scripts/live-test.mjs getShop shop_id=12345
 *
 * Only the HTTP status and response body are printed — credentials stay private.
 */
import { readFileSync } from "node:fs";
import { loadCatalog } from "../dist/catalog.js";
import { EtsyClient } from "../dist/http.js";

// --- load .env into process.env without echoing values ---
try {
  const env = readFileSync(new URL("../.env", import.meta.url), "utf8");
  for (const line of env.split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
} catch {
  console.error("No .env file found at project root. Create it first (see README).");
  process.exit(1);
}

const apiKey = process.env.ETSY_API_KEY?.trim();
if (!apiKey) {
  console.error("ETSY_API_KEY missing from .env");
  process.exit(1);
}

const cfg = {
  apiKey,
  clientId: apiKey.split(":")[0],
  accessToken: process.env.ETSY_ACCESS_TOKEN?.trim() || undefined,
  refreshToken: process.env.ETSY_REFRESH_TOKEN?.trim() || undefined,
};

const [, , opId = "getMe", ...pairs] = process.argv;
const params = {};
for (const p of pairs) {
  const i = p.indexOf("=");
  if (i > 0) params[p.slice(0, i)] = p.slice(i + 1);
}

const catalog = loadCatalog();
const op = catalog.byId.get(opId);
if (!op) {
  console.error(`Unknown operationId '${opId}'.`);
  process.exit(1);
}

console.log(`→ ${op.method} ${op.path}  (scopes: ${op.scopes.join(", ") || "none"})`);
const res = await client_exec();
async function client_exec() {
  const client = new EtsyClient(cfg, catalog);
  return client.execute(op, params);
}
console.log(`← status ${res.status} ${res.ok ? "OK" : "ERROR"}`);
console.log(JSON.stringify(res.data, null, 2));
process.exit(res.ok ? 0 : 2);
