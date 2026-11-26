#!/usr/bin/env node

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { BridgeClient } from "./bridge/client.js";
import { createMcpServer } from "./server.js";
import { ZenMcpService } from "./service.js";
import { defaultStateDir } from "./util.js";

async function main(): Promise<void> {
  const stateDir = process.env.ZEN_MCP_STATE_DIR ?? defaultStateDir();
  const bridge = new BridgeClient(stateDir);
  const service = new ZenMcpService(bridge);
  const server = createMcpServer(service);
  const transport = new StdioServerTransport();
  let stopping = false;

  const shutdown = async (exitCode = 0): Promise<void> => {
    if (stopping) {
      return;
    }
    stopping = true;
    try {
      await server.close();
    } finally {
      await bridge.stop();
    }
    process.exitCode = exitCode;
  };

  process.once("SIGINT", () => {
    void shutdown(130);
  });
  process.once("SIGTERM", () => {
    void shutdown(143);
  });
  transport.onclose = () => {
    void shutdown();
  };
  transport.onerror = error => {
    process.stderr.write(`zen-mcp transport error: ${error.message}\n`);
    void shutdown(1);
  };
  process.stdin.once("end", () => {
    void shutdown();
  });

  try {
    await bridge.start();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `zen-mcp bridge startup failed; MCP tools remain available: ${message}\n`,
    );
  }
  try {
    await server.connect(transport);
  } catch (error) {
    await shutdown(1);
    throw error;
  }
  process.stderr.write(
    bridge.getStatus().startupError
      ? "zen-mcp MCP server ready; Zen bridge unavailable\n"
      : `zen-mcp ready; bridge endpoint file: ${bridge.connectionFile}\n`,
  );
}

main().catch(error => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`zen-mcp: ${message}\n`);
  process.exitCode = 1;
});
