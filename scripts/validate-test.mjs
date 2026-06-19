#!/usr/bin/env node
/**
 * Offline test for the pre-flight OpenAPI request validator (src/validate.ts).
 *
 * No network, no credentials — it only checks that requests are accepted or
 * rejected against the spec before they would ever be sent. Build first
 * (`npm run build`), then:
 *
 *   node scripts/validate-test.mjs
 *
 * Exits 0 if both the "good" and "bad" cases behave as expected, 1 otherwise.
 */
import { loadCatalog } from "../dist/catalog.js";
import { RequestValidator } from "../dist/validate.js";

const catalog = loadCatalog();
const validator = new RequestValidator(catalog);

let failures = 0;

/** Assert a request validates with no errors. */
function expectGood(operationId, params) {
  const op = catalog.byId.get(operationId);
  const errors = op ? validator.validate(op, params) : [`unknown operationId '${operationId}'`];
  const passed = errors.length === 0;
  console.log(`\n[GOOD] ${operationId} ${JSON.stringify(params)}`);
  if (passed) {
    console.log("  ✓ conforms to the spec (0 violations)");
  } else {
    failures++;
    console.log("  ✗ expected it to pass, but got:");
    for (const e of errors) console.log("      - " + e);
  }
}

/** Assert a request is rejected, optionally requiring specific violations. */
function expectBad(operationId, params, mustMention = []) {
  const op = catalog.byId.get(operationId);
  const errors = op ? validator.validate(op, params) : [`unknown operationId '${operationId}'`];
  const mentioned = mustMention.every((m) => errors.some((e) => e.includes(m)));
  const passed = errors.length > 0 && mentioned;
  console.log(`\n[BAD]  ${operationId} ${JSON.stringify(params)}`);
  if (passed) {
    console.log(`  ✓ correctly rejected with ${errors.length} violation(s):`);
    for (const e of errors) console.log("      - " + e);
  } else {
    failures++;
    console.log("  ✗ expected rejection" + (mustMention.length ? ` mentioning ${JSON.stringify(mustMention)}` : ""));
    console.log("    got: " + (errors.length ? JSON.stringify(errors) : "no violations"));
  }
}

// --- GOOD: a fully spec-compliant createDraftListing -----------------------
// when_made must be a real enum value; pull the first allowed one from the spec.
const createOp = catalog.byId.get("createDraftListing");
const whenMade = createOp.bodySchema.properties.when_made.enum[0];
expectGood("createDraftListing", {
  shop_id: 12345,
  quantity: 3,
  title: "Hand-thrown ceramic mug",
  description: "A small batch stoneware mug.",
  price: 24.0,
  who_made: "i_did",
  when_made: whenMade,
  taxonomy_id: 1,
});

// --- BAD: same operation, three independent spec violations -----------------
//   * who_made: "banana"  → not in the enum
//   * surprise_field      → not defined for this operation (strict-reject)
//   * (quantity omitted)  → required body field missing
expectBad(
  "createDraftListing",
  {
    shop_id: 12345,
    title: "Broken request",
    description: "Should never reach Etsy.",
    price: 24.0,
    who_made: "banana",
    when_made: whenMade,
    taxonomy_id: 1,
    surprise_field: "nope",
  },
  ["who_made", "surprise_field", "quantity"]
);

console.log(failures === 0 ? "\nAll validation tests passed." : `\n${failures} validation test(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
