#!/usr/bin/env node
// Entry point for `npx specinbox-mcp`: stdio transport, API key from the
// environment only. stdout belongs to the MCP protocol, so every human-facing
// line goes to stderr, and the key itself is never printed anywhere.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { DEFAULT_API_URL } from "./client.js";
import { createServer } from "./server.js";

const apiKey = process.env.SPECINBOX_API_KEY;
if (!apiKey) {
  console.error(
    [
      "specinbox-mcp: SPECINBOX_API_KEY is not set.",
      "Create a key at https://specinbox.com/keys (tm_test_ for the sandbox, tm_live_ for real mail) and pass it as an environment variable, for example:",
      "  claude mcp add specinbox -e SPECINBOX_API_KEY=tm_test_... -- npx -y specinbox-mcp",
      "or, until the npm package is published, from a clone:",
      "  claude mcp add specinbox -e SPECINBOX_API_KEY=tm_test_... -- node /path/to/specinbox-mcp/dist/index.js",
      "Docs: https://specinbox.com/docs/mcp",
    ].join("\n"),
  );
  process.exit(1);
}
if (!/^tm_(live|test)_/.test(apiKey)) {
  console.error("specinbox-mcp: warning: SPECINBOX_API_KEY does not look like a Specinbox key (expected a tm_live_ or tm_test_ prefix).");
}

const apiUrl = process.env.SPECINBOX_API_URL || DEFAULT_API_URL;
const server = createServer({ apiKey, apiUrl });
await server.connect(new StdioServerTransport());
console.error(`specinbox-mcp: ready (${apiUrl}, ${apiKey.startsWith("tm_test_") ? "test" : "live"} mode)`);
