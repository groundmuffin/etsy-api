/**
 * Etsy HTTP client: builds requests from a catalog Operation + a flat params
 * object, attaches auth, and transparently refreshes the OAuth access token.
 */
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type { Catalog, Operation } from "./catalog.js";
import type { Config } from "./config.js";
import type { RequestValidator } from "./validate.js";

export interface ExecuteResult {
  status: number;
  ok: boolean;
  data: unknown;
}

export class EtsyClient {
  /** Live access token, kept in memory so refreshes survive within the process. */
  private accessToken?: string;

  constructor(private cfg: Config, private catalog: Catalog, private validator: RequestValidator) {
    this.accessToken = cfg.accessToken;
  }

  /**
   * Split a flat params object into path/query/body buckets based on the
   * operation's declared parameters. Anything not a known path/query param is
   * treated as a request-body field.
   */
  private routeParams(op: Operation, params: Record<string, unknown>) {
    const pathParams: Record<string, unknown> = {};
    const queryParams: Record<string, unknown> = {};
    const body: Record<string, unknown> = {};
    const pathNames = new Set(op.params.filter((p) => p.in === "path").map((p) => p.name));
    const queryNames = new Set(op.params.filter((p) => p.in === "query").map((p) => p.name));

    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null) continue;
      if (k === "file_path") continue; // reserved for multipart uploads
      if (pathNames.has(k)) pathParams[k] = v;
      else if (queryNames.has(k)) queryParams[k] = v;
      else body[k] = v;
    }
    return { pathParams, queryParams, body };
  }

  private buildUrl(op: Operation, pathParams: Record<string, unknown>, queryParams: Record<string, unknown>) {
    let path = op.path;
    for (const [k, v] of Object.entries(pathParams)) {
      path = path.replace(`{${k}}`, encodeURIComponent(String(v)));
    }
    const missing = path.match(/\{([^}]+)\}/g);
    if (missing) {
      throw new Error(`Missing required path parameter(s): ${missing.map((m) => m.slice(1, -1)).join(", ")}`);
    }
    const url = new URL(this.catalog.baseUrl + path);
    for (const [k, v] of Object.entries(queryParams)) {
      if (Array.isArray(v)) for (const item of v) url.searchParams.append(k, String(item));
      else url.searchParams.set(k, String(v));
    }
    return url.toString();
  }

  private authHeaders(op: Operation): Record<string, string> {
    const headers: Record<string, string> = { "x-api-key": this.cfg.apiKey };
    if ((op.requiresOAuth || this.accessToken) && this.accessToken) {
      headers["Authorization"] = `Bearer ${this.accessToken}`;
    }
    return headers;
  }

  private buildBody(
    op: Operation,
    body: Record<string, unknown>,
    filePath: string | undefined,
    headers: Record<string, string>
  ): BodyInit | undefined {
    const ct = op.bodyContentType;
    if (!ct) return undefined;

    if (ct === "application/json") {
      headers["Content-Type"] = "application/json";
      return JSON.stringify(body);
    }

    if (ct === "multipart/form-data") {
      const form = new FormData();
      // The binary field name (image/file/video) comes from the spec's `format: binary`.
      const fileField = op.bodyFields.find((f) => f.binary)?.name ?? "image";
      if (filePath) {
        const buf = readFileSync(filePath);
        form.append(fileField, new Blob([buf]), basename(filePath));
      }
      for (const [k, v] of Object.entries(body)) {
        if (k === fileField) continue; // already appended from file_path
        if (Array.isArray(v)) for (const item of v) form.append(k, String(item));
        else form.append(k, String(v));
      }
      // Content-Type (with boundary) is set automatically for FormData.
      return form;
    }

    // application/x-www-form-urlencoded (Etsy's default for writes)
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    const usp = new URLSearchParams();
    for (const [k, v] of Object.entries(body)) {
      if (Array.isArray(v)) for (const item of v) usp.append(k, String(item));
      else usp.append(k, String(v));
    }
    return usp.toString();
  }

  /** Exchange the refresh token for a new access token. Returns false if not possible. */
  private async refreshAccessToken(): Promise<boolean> {
    if (!this.cfg.refreshToken) return false;
    const res = await fetch(this.catalog.tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: this.cfg.clientId,
        refresh_token: this.cfg.refreshToken,
      }).toString(),
    });
    if (!res.ok) return false;
    const json: any = await res.json().catch(() => null);
    if (!json?.access_token) return false;
    this.accessToken = json.access_token;
    if (json.refresh_token) this.cfg.refreshToken = json.refresh_token;
    return true;
  }

  async execute(op: Operation, params: Record<string, unknown>): Promise<ExecuteResult> {
    // Pre-flight: block anything that doesn't conform to the OpenAPI spec
    // before it ever hits the network.
    const violations = this.validator.validate(op, params);
    if (violations.length > 0) {
      return {
        status: 0,
        ok: false,
        data: {
          error: "Request does not conform to the Etsy OpenAPI schema; not sent.",
          operationId: op.operationId,
          validationErrors: violations,
        },
      };
    }

    const filePath = typeof params.file_path === "string" ? params.file_path : undefined;
    const { pathParams, queryParams, body } = this.routeParams(op, params);

    const send = async (): Promise<Response> => {
      const url = this.buildUrl(op, pathParams, queryParams);
      const headers = this.authHeaders(op);
      const bodyInit =
        op.method === "GET" || op.method === "DELETE"
          ? undefined
          : this.buildBody(op, body, filePath, headers);
      return fetch(url, { method: op.method, headers, body: bodyInit });
    };

    let res = await send();
    // On 401, try a single refresh-and-retry if we have a refresh token.
    if (res.status === 401 && (await this.refreshAccessToken())) {
      res = await send();
    }

    const text = await res.text();
    let data: unknown = text;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      /* leave as text */
    }
    return { status: res.status, ok: res.ok, data };
  }
}
