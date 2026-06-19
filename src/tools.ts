/**
 * Tool registration: two generic tools (search_actions, execute_action) covering
 * all 103 operations, plus a handful of promoted named tools for common tasks.
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Catalog, Operation } from "./catalog.js";
import type { EtsyClient } from "./http.js";

/** Operations promoted to first-class tools so the common path needs no search. */
const PROMOTED: { id: string; tool: string }[] = [
  { id: "getMe", tool: "etsy_get_me" },
  { id: "getShop", tool: "etsy_get_shop" },
  { id: "getListingsByShop", tool: "etsy_get_listings_by_shop" },
  { id: "getListing", tool: "etsy_get_listing" },
  { id: "createDraftListing", tool: "etsy_create_draft_listing" },
  { id: "updateListing", tool: "etsy_update_listing" },
  { id: "getShopReceipts", tool: "etsy_get_shop_receipts" },
  { id: "getListingInventory", tool: "etsy_get_listing_inventory" },
];

const RESULT_LIMIT = 12;

function tokenize(s: string): string[] {
  return s.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

/** Compact, ranked keyword search over the operation catalog. */
function searchOps(catalog: Catalog, query: string, limit = RESULT_LIMIT): Operation[] {
  const terms = tokenize(query);
  if (terms.length === 0) return catalog.operations.slice(0, limit);
  const scored = catalog.operations.map((op) => {
    const hay = tokenize(
      [op.operationId, op.summary, op.description, op.path, op.tags.join(" ")].filter(Boolean).join(" ")
    );
    const hayset = new Set(hay);
    let score = 0;
    for (const t of terms) {
      if (hayset.has(t)) score += 2;
      else if (hay.some((h) => h.includes(t))) score += 1;
      // operationId hits are worth more
      if (op.operationId.toLowerCase().includes(t)) score += 3;
    }
    return { op, score };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((s) => s.op);
}

/** A trimmed view of an operation for search results / catalog display. */
function describeOp(op: Operation) {
  return {
    operationId: op.operationId,
    method: op.method,
    path: op.path,
    summary: op.summary,
    scopes: op.scopes,
    requiresOAuth: op.requiresOAuth,
    parameters: op.params.map((p) => ({
      name: p.name,
      in: p.in,
      required: p.required,
      type: p.type,
      description: p.description,
    })),
    body:
      op.bodyContentType &&
      {
        contentType: op.bodyContentType,
        fields: op.bodyFields.map((f) => ({
          name: f.name,
          required: f.required,
          type: f.type,
          description: f.description,
        })),
      },
  };
}

/** Derive MCP tool annotations from an operation's HTTP method. */
function annotationsForOp(op: Operation) {
  const readOnly = op.method === "GET";
  return {
    readOnlyHint: readOnly,
    destructiveHint: op.method === "DELETE",
    // PUT/DELETE are idempotent by HTTP semantics; POST/PATCH are not.
    idempotentHint: op.method === "PUT" || op.method === "DELETE",
    openWorldHint: true, // every operation talks to the Etsy API
  };
}

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}
function fail(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

/** Build a zod raw shape from an operation so a promoted tool exposes real fields. */
function shapeForOp(op: Operation): z.ZodRawShape {
  const shape: z.ZodRawShape = {};
  const add = (name: string, required: boolean, type: string, desc?: string) => {
    let base: z.ZodTypeAny =
      type.endsWith("[]") ? z.array(z.any())
        : type === "integer" || type === "number" ? z.number()
        : type === "boolean" ? z.boolean()
        : type === "string" ? z.string()
        : z.any();
    if (desc) base = base.describe(desc);
    shape[name] = required ? base : base.optional();
  };
  for (const p of op.params) add(p.name, p.required, p.type, p.description);
  for (const f of op.bodyFields) add(f.name, f.required, f.type, f.description);
  if (op.bodyContentType === "multipart/form-data") {
    shape.file_path = z.string().optional().describe("Local path to the file to upload.");
  }
  return shape;
}

export function registerTools(server: McpServer, catalog: Catalog, client: EtsyClient) {
  // --- search_actions -------------------------------------------------------
  server.registerTool(
    "etsy_search_actions",
    {
      title: "Search Etsy actions",
      description:
        "Search the full catalog of Etsy Open API v3 operations by natural-language intent " +
        "(e.g. 'create a listing', 'orders for my shop', 'shipping profiles'). Returns matching " +
        "operationIds with their HTTP method, path, required OAuth scopes, and parameter/body " +
        "schemas. Use the returned operationId with etsy_execute_action to run it.",
      inputSchema: {
        query: z.string().describe("Natural-language description of what you want to do."),
        limit: z.number().int().min(1).max(50).optional().describe(`Max results (default ${RESULT_LIMIT}).`),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, limit }) => {
      const ops = searchOps(catalog, query, limit ?? RESULT_LIMIT);
      if (ops.length === 0) return ok({ query, results: [], note: "No matching operations." });
      return ok({ query, count: ops.length, results: ops.map(describeOp) });
    }
  );

  // --- execute_action -------------------------------------------------------
  server.registerTool(
    "etsy_execute_action",
    {
      title: "Execute an Etsy action",
      description:
        "Execute any Etsy Open API v3 operation by its operationId. Pass all path, query, and " +
        "request-body values as a single flat object in `params`; the server routes each key to " +
        "the right place based on the operation schema. For file uploads, pass `file_path`. " +
        "Discover operationIds and their parameters with etsy_search_actions first.",
      inputSchema: {
        operationId: z.string().describe("The operationId to run, e.g. 'createDraftListing'."),
        params: z
          .record(z.any())
          .optional()
          .describe("Flat object of path/query/body values for the operation."),
      },
      // Generic executor can run reads or writes, so no readOnly/destructive hint —
      // the host assumes worst case and confirms.
      annotations: { openWorldHint: true },
    },
    async ({ operationId, params }) => {
      const op = catalog.byId.get(operationId);
      if (!op) return fail(`Unknown operationId '${operationId}'. Use etsy_search_actions to find it.`);
      try {
        const res = await client.execute(op, params ?? {});
        return res.ok
          ? ok({ operationId, status: res.status, data: res.data })
          : fail(JSON.stringify({ operationId, status: res.status, error: res.data }, null, 2));
      } catch (err) {
        return fail(`Failed to execute ${operationId}: ${(err as Error).message}`);
      }
    }
  );

  // --- promoted named tools -------------------------------------------------
  for (const { id, tool } of PROMOTED) {
    const op = catalog.byId.get(id);
    if (!op) continue; // spec drift safety
    const scopeNote = op.scopes.length ? ` Requires OAuth scope(s): ${op.scopes.join(", ")}.` : "";
    server.registerTool(
      tool,
      {
        title: op.summary ?? id,
        description: `${op.summary ?? id} (${op.method} ${op.path}).${scopeNote}`,
        inputSchema: shapeForOp(op),
        annotations: annotationsForOp(op),
      },
      async (args: Record<string, unknown>) => {
        try {
          const res = await client.execute(op, args ?? {});
          return res.ok
            ? ok({ operationId: id, status: res.status, data: res.data })
            : fail(JSON.stringify({ operationId: id, status: res.status, error: res.data }, null, 2));
        } catch (err) {
          return fail(`Failed to execute ${id}: ${(err as Error).message}`);
        }
      }
    );
  }
}
