/**
 * Parses the Etsy OpenAPI spec (3.0.0.json) into a flat catalog of operations.
 * The catalog is the single source of truth the tools search and execute against.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface ParamInfo {
  name: string;
  in: "path" | "query";
  required: boolean;
  type: string;
  description?: string;
}

export interface BodyField {
  name: string;
  required: boolean;
  type: string;
  description?: string;
  /** True for `format: binary` fields — the actual file payload in uploads. */
  binary?: boolean;
}

export interface Operation {
  operationId: string;
  method: string; // upper-case HTTP verb
  path: string; // e.g. /v3/application/shops/{shop_id}/listings
  summary?: string;
  description?: string;
  tags: string[];
  /** OAuth2 scopes this operation requires; empty means api_key alone suffices. */
  scopes: string[];
  /** True if the operation declares an oauth2 security requirement. */
  requiresOAuth: boolean;
  params: ParamInfo[];
  /** Request body media type, if any. */
  bodyContentType?: "application/x-www-form-urlencoded" | "application/json" | "multipart/form-data";
  bodyFields: BodyField[];
}

export interface Catalog {
  baseUrl: string;
  tokenUrl: string;
  operations: Operation[];
  byId: Map<string, Operation>;
}

const HTTP_METHODS = ["get", "post", "put", "delete", "patch"];

/** Follows a single $ref within the document. */
function deref(doc: any, node: any, seen = new Set<string>()): any {
  let cur = node;
  while (cur && typeof cur === "object" && typeof cur.$ref === "string") {
    const ref: string = cur.$ref;
    if (seen.has(ref)) return {}; // cycle guard
    seen.add(ref);
    const parts = ref.replace(/^#\//, "").split("/");
    let target: any = doc;
    for (const p of parts) target = target?.[decodeURIComponent(p.replace(/~1/g, "/").replace(/~0/g, "~"))];
    cur = target;
  }
  return cur;
}

function schemaType(doc: any, schema: any): string {
  const s = deref(doc, schema) ?? {};
  if (Array.isArray(s.type)) return s.type.join("|");
  if (s.type) return s.type === "array" ? `${schemaType(doc, s.items)}[]` : s.type;
  if (s.enum) return "enum";
  if (s.oneOf || s.anyOf || s.allOf) return "object";
  return "any";
}

function locateSpec(): string {
  // dist/catalog.js -> project root holds 3.0.0.json
  return fileURLToPath(new URL("../3.0.0.json", import.meta.url));
}

let cached: Catalog | undefined;

export function loadCatalog(specPath = locateSpec()): Catalog {
  if (cached) return cached;
  const doc = JSON.parse(readFileSync(specPath, "utf8"));
  const baseUrl: string = doc.servers?.[0]?.url ?? "https://openapi.etsy.com";
  const tokenUrl: string =
    doc.components?.securitySchemes?.oauth2?.flows?.authorizationCode?.tokenUrl ??
    "https://openapi.etsy.com/v3/public/oauth/token";

  const operations: Operation[] = [];

  for (const [path, pathItem] of Object.entries<any>(doc.paths)) {
    for (const [method, raw] of Object.entries<any>(pathItem)) {
      if (!HTTP_METHODS.includes(method)) continue;
      const op = raw;
      if (!op?.operationId) continue;

      // Security: collect oauth2 scopes from this op's own security block.
      const scopes = new Set<string>();
      let requiresOAuth = false;
      for (const req of op.security ?? []) {
        if (req && typeof req === "object" && "oauth2" in req) {
          requiresOAuth = true;
          for (const sc of req.oauth2 ?? []) scopes.add(sc);
        }
      }

      // Parameters (path + query). Header params are auth-only and handled separately.
      const params: ParamInfo[] = [];
      for (const p0 of op.parameters ?? []) {
        const p = deref(doc, p0);
        if (!p || (p.in !== "path" && p.in !== "query")) continue;
        params.push({
          name: p.name,
          in: p.in,
          required: !!p.required,
          type: schemaType(doc, p.schema),
          description: p.description,
        });
      }

      // Request body.
      let bodyContentType: Operation["bodyContentType"];
      const bodyFields: BodyField[] = [];
      const content = op.requestBody?.content ?? {};
      const ct =
        ["application/x-www-form-urlencoded", "application/json", "multipart/form-data"].find(
          (c) => c in content
        ) || Object.keys(content)[0];
      if (ct) {
        bodyContentType = ct as Operation["bodyContentType"];
        const schema = deref(doc, content[ct]?.schema) ?? {};
        const required: string[] = schema.required ?? [];
        for (const [name, prop0] of Object.entries<any>(schema.properties ?? {})) {
          const prop = deref(doc, prop0);
          bodyFields.push({
            name,
            required: required.includes(name),
            type: schemaType(doc, prop),
            description: prop?.description,
            binary: prop?.format === "binary",
          });
        }
      }

      operations.push({
        operationId: op.operationId,
        method: method.toUpperCase(),
        path,
        summary: op.summary,
        description: op.description,
        tags: op.tags ?? [],
        scopes: [...scopes],
        requiresOAuth,
        params,
        bodyContentType,
        bodyFields,
      });
    }
  }

  const byId = new Map(operations.map((o) => [o.operationId, o]));
  cached = { baseUrl, tokenUrl, operations, byId };
  return cached;
}
