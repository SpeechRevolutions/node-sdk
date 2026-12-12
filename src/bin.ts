#!/usr/bin/env node
/**
 * The `speechrevolutions` command. Commands live in cli.ts; `mcp` starts the stdio MCP server.
 */

import { runCli } from "./cli.js";

runCli(process.argv.slice(2)).then(
  (code) => {
    // `mcp` keeps running on stdio; everything else exits with its code
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  },
);
