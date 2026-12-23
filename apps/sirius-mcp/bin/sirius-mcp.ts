#!/usr/bin/env bun
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildSiriusMcpServer } from '../src/server.js';
import { exitOnTransportFailure } from '../src/transport-failure.js';

/**
 * Stdio MCP server entry. Claude Code, Claude Desktop, and similar
 * clients spawn this as a subprocess and speak JSON-RPC over
 * stdin/stdout. Nothing else may write to stdout — diagnostics go to
 * stderr.
 */

async function main(): Promise<void> {
  const server = buildSiriusMcpServer();
  exitOnTransportFailure(server.server, {
    stderr: process.stderr,
    setExitCode: (code) => {
      process.exitCode = code;
    },
    exit: (code) => process.exit(code),
    unrefTimer: (callback, ms) => {
      setTimeout(callback, ms).unref();
    },
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write('sirius-mcp: ready (stdio)\n');
}

main().catch((err) => {
  process.stderr.write(`sirius-mcp: fatal ${(err as Error).message}\n`);
  process.exit(1);
});
