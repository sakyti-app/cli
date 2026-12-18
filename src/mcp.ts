#!/usr/bin/env node
/** The `sakyti-mcp` bin: Sakyti's MCP server on stdio. */

import { runMcpServer } from "./server.js";

runMcpServer().catch((error: unknown) => {
  process.stderr.write(`sakyti-mcp: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
