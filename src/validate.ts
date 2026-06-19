/**
 * Pre-flight request validation against the OpenAPI definition.
 *
 * Before the HTTP client sends anything, every request is checked against the
 * operation's own schema (parameters + request body) compiled from `3.0.0.json`.
 * The goal is a local guarantee that what we put on the wire conforms to the
 * spec — invalid requests are blocked here rather than round-tripped to Etsy.
 *
 * Strictness (per project decision): unknown parameters are rejected outright,
 * and any violation blocks the request.
 */
import { Ajv, type ValidateFunction } from "ajv";
import addFormatsModule from "ajv-formats";
import type { Catalog, Operation, ParamInfo } from "./catalog.js";

// ajv-formats ships as CommonJS; under Node16 ESM the callable lives on
// `.default` in some toolchains and at the top level in others.
const addFormats = ((addFormatsModule as any).default ?? addFormatsModule) as (ajv: Ajv) => Ajv;

export class RequestValidator {
  private ajv: Ajv;
  /** Compiled validators, cached per operation/param. `null` = no schema to check. */
  private bodyCache = new Map<string, ValidateFunction | null>();
  private paramCache = new Map<string, ValidateFunction | null>();

  constructor(private catalog: Catalog) {
    // coerceTypes: form/query values legitimately travel as strings, so accept
    // "5" for an integer etc. while still enforcing enums, ranges and formats.
    // strict:false: tolerate leftover OpenAPI keywords (e.g. unknown formats).
    // logger:false silences benign warnings about Etsy's custom string formats
    // (e.g. "ISO 3166-1 alpha-2"), which are intentionally not enforced.
    this.ajv = new Ajv({ allErrors: true, coerceTypes: true, strict: false, logger: false });
    addFormats(this.ajv);
  }

  /**
   * Validate a flat params object against `op`. Returns a list of human-readable
   * violations; an empty list means the request conforms to the spec.
   */
  validate(op: Operation, params: Record<string, unknown>): string[] {
    const errors: string[] = [];
    const present = (v: unknown) => v !== undefined && v !== null;

    const pathNames = new Set(op.params.filter((p) => p.in === "path").map((p) => p.name));
    const queryNames = new Set(op.params.filter((p) => p.in === "query").map((p) => p.name));
    const bodyNames = new Set(op.bodyFields.map((f) => f.name));

    // 1. Unknown parameters — reject (strict). Anything not declared as a
    //    path/query param or body field would otherwise be silently sent.
    for (const [k, v] of Object.entries(params)) {
      if (!present(v)) continue;
      if (k === "file_path") continue; // reserved for multipart uploads
      if (!pathNames.has(k) && !queryNames.has(k) && !bodyNames.has(k)) {
        errors.push(`Unknown parameter '${k}' is not defined for ${op.operationId}.`);
      }
    }

    // 2. Required path/query parameters must be present.
    for (const p of op.params) {
      if (p.required && !present(params[p.name])) {
        errors.push(`Missing required ${p.in} parameter '${p.name}'.`);
      }
    }

    // 3. Each supplied path/query value must match its schema.
    for (const p of op.params) {
      const v = params[p.name];
      if (!present(v)) continue;
      const validate = this.paramValidator(op, p);
      if (validate && !validate(clone(v))) {
        errors.push(...formatErrors(`parameter '${p.name}'`, validate));
      }
    }

    // 4. Request body (required fields + per-field schema) — Ajv against the
    //    operation's resolved body schema. Binary/file fields are excluded.
    if (op.bodySchema) {
      const validate = this.bodyValidator(op);
      if (validate) {
        const bodyData: Record<string, unknown> = {};
        for (const f of op.bodyFields) {
          if (f.binary) continue;
          if (present(params[f.name])) bodyData[f.name] = clone(params[f.name]);
        }
        if (!validate(bodyData)) errors.push(...formatErrors("body", validate));
      }
    }

    return errors;
  }

  private paramValidator(op: Operation, p: ParamInfo): ValidateFunction | null {
    const key = `${op.operationId}::${p.in}::${p.name}`;
    if (!this.paramCache.has(key)) {
      this.paramCache.set(key, p.schema ? this.compile(p.schema) : null);
    }
    return this.paramCache.get(key) ?? null;
  }

  private bodyValidator(op: Operation): ValidateFunction | null {
    const key = op.operationId;
    if (!this.bodyCache.has(key)) {
      this.bodyCache.set(key, op.bodySchema ? this.compile(op.bodySchema) : null);
    }
    return this.bodyCache.get(key) ?? null;
  }

  /** Compile a schema, degrading to null (skip validation) if Ajv rejects it. */
  private compile(schema: any): ValidateFunction | null {
    try {
      return this.ajv.compile(schema);
    } catch {
      return null;
    }
  }
}

/** Deep-clone a value so Ajv's `coerceTypes` never mutates what we send. */
function clone<T>(v: T): T {
  if (v === null || typeof v !== "object") return v;
  return JSON.parse(JSON.stringify(v));
}

/** Turn Ajv errors into readable, prefixed messages. */
function formatErrors(prefix: string, validate: ValidateFunction): string[] {
  return (validate.errors ?? []).map((e) => {
    const where = e.instancePath ? `${prefix}${e.instancePath}` : prefix;
    return `${where} ${e.message ?? "is invalid"}`.trim();
  });
}
