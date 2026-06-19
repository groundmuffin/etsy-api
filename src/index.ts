#!/usr/bin/env node
/**
 * Etsy MCP server — stdio transport.
 * Wraps the Etsy Open API v3 (generated from 3.0.0.json) as MCP tools.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { loadCatalog } from "./catalog.js";
import { EtsyClient } from "./http.js";
import { RequestValidator } from "./validate.js";
import { registerTools } from "./tools.js";

async function main() {
  const config = loadConfig();
  const catalog = loadCatalog();
  const validator = new RequestValidator(catalog);
  const client = new EtsyClient(config, catalog, validator);

  const server = new McpServer(
    {
      name: "etsy-api",
      version: "0.1.0",
    },
    {
      instructions:
        "Wraps the Etsy Open API v3. Use etsy_search_actions to find an operationId and its " +
        "parameters, then run it with etsy_execute_action (or a promoted etsy_* tool). Most write " +
        "operations need a user OAuth token with a specific scope — the search result lists each " +
        "operation's required scopes; if a call fails with 401, the right scope or token is missing.",
    }
  );

  registerTools(server, catalog, client);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stderr is safe for logging; stdout is the MCP channel.
  console.error(
    `etsy-api ready: ${catalog.operations.length} operations available via etsy_search_actions / etsy_execute_action.`
  );
}

main().catch((err) => {
  console.error("etsy-api failed to start:", err);
  process.exit(1);
});
