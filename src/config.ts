/**
 * Runtime configuration, read from environment variables that the MCP host
 * passes through its server `env` block.
 *
 *   ETSY_API_KEY       - sent verbatim as the `x-api-key` header. Etsy documents
 *                        this as `keystring:shared_secret`, but in practice the
 *                        keystring alone also works. Paste whatever Etsy gave you.
 *   ETSY_ACCESS_TOKEN  - OAuth2 access token, sent as `Authorization: Bearer`.
 *                        Etsy access tokens expire ~1 hour after issue.
 *   ETSY_REFRESH_TOKEN - OAuth2 refresh token (optional). If present, the server
 *                        silently refreshes the access token when it expires.
 *                        Refresh tokens last ~90 days.
 */
export interface Config {
  apiKey: string;
  /** The OAuth client_id used for token refresh = the keystring portion of apiKey. */
  clientId: string;
  accessToken?: string;
  refreshToken?: string;
}

export function loadConfig(): Config {
  const apiKey = process.env.ETSY_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      "ETSY_API_KEY is required (your Etsy app keystring, sent as the x-api-key header)."
    );
  }
  return {
    apiKey,
    // client_id for OAuth is the keystring, i.e. the part before any ':'.
    clientId: apiKey.split(":")[0],
    accessToken: process.env.ETSY_ACCESS_TOKEN?.trim() || undefined,
    refreshToken: process.env.ETSY_REFRESH_TOKEN?.trim() || undefined,
  };
}
