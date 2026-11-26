import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { BridgeClient } from "../src/bridge/client.js";
import { SessionModel } from "../src/state/session.js";
import { PROTOCOL_VERSION } from "../src/types.js";
import { cloneSnapshotFixture } from "./fixtures.js";

interface ConnectionFile {
  protocol: number;
  host: string;
  port: number;
  token: string;
  createdAt: string;
}

const clients = new Set<BridgeClient>();
const sockets = new Set<WebSocket>();
const roots = new Set<string>();

afterEach(async () => {
  for (const socket of sockets) {
    socket.terminate();
  }
  sockets.clear();
  for (const client of clients) {
    await client.stop();
  }
  clients.clear();
  await Promise.all(
    [...roots].map(root => rm(root, { recursive: true, force: true })),
  );
  roots.clear();
});

async function startClient(): Promise<{
  client: BridgeClient;
  connection: ConnectionFile;
}> {
  const root = await mkdtemp(join(tmpdir(), "zen-mcp-bridge-client-"));
  roots.add(root);
  const client = new BridgeClient(root, { authTimeoutMs: 500 });
  clients.add(client);
  await client.start();
  const connection = JSON.parse(
    await readFile(client.connectionFile, "utf8"),
  ) as ConnectionFile;
  return { client, connection };
}

function waitForSession(
  client: BridgeClient,
  previous: BridgeClient["currentSession"],
  timeoutMs = 2_000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("Timed out waiting for bridge authentication."));
    }, timeoutMs);
    client.setSessionListener(() => {
      if (client.currentSession && client.currentSession !== previous) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
}

async function openSocket(
  connection: ConnectionFile,
): Promise<WebSocket> {
  const socket = new WebSocket(`ws://${connection.host}:${connection.port}`);
  sockets.add(socket);
  socket.on("error", () => {
    // Assertions inspect the close event or rejected request.
  });
  await once(socket, "open");
  return socket;
}

async function authenticate(
  client: BridgeClient,
  connection: ConnectionFile,
  token = connection.token,
): Promise<WebSocket> {
  const socket = await openSocket(connection);
  const previous = client.currentSession;
  const activated = waitForSession(client, previous);
  socket.send(
    JSON.stringify({
      type: "hello",
      protocol: PROTOCOL_VERSION,
      token,
      bridgeVersion: "0.1.0",
      zenVersion: "1.24b",
      profilePath: "/tmp/temporary-zen-profile",
    }),
  );
  await activated;
  return socket;
}

describe("bridge client", () => {
  it("writes a private connection file and rejects an invalid hello", async () => {
    const { client, connection } = await startClient();
    expect(connection).toMatchObject({
      protocol: PROTOCOL_VERSION,
      host: "127.0.0.1",
    });
    expect(connection.port).toBeGreaterThan(0);
    expect(connection.token.length).toBeGreaterThan(20);
    expect((await stat(client.connectionFile)).mode & 0o777).toBe(0o600);

    const socket = await openSocket(connection);
    const closed = once(socket, "close");
    socket.send(
      JSON.stringify({
        type: "hello",
        protocol: PROTOCOL_VERSION,
        token: "not-the-token",
        bridgeVersion: "0.1.0",
        zenVersion: "1.24b",
        profilePath: "/tmp/temporary-zen-profile",
      }),
    );
    const [code, reason] = (await closed) as [number, Buffer];
    expect(code).toBe(1008);
    expect(reason.toString()).toContain("authentication failed");
    expect(client.currentSession).toBeNull();
  });

  it("locks the state directory to one active server", async () => {
    const { client } = await startClient();
    expect(client.currentSession).toBeNull();
    const second = new BridgeClient(client.stateDir);
    await expect(second.start()).rejects.toMatchObject({
      code: "SERVER_ALREADY_RUNNING",
    });
    expect(second.getStatus().startupError).toMatchObject({
      code: "SERVER_ALREADY_RUNNING",
    });
    await expect(second.request("snapshot", {})).rejects.toMatchObject({
      code: "SERVER_ALREADY_RUNNING",
    });
  });

  it("cleans up a failed start and can start again", async () => {
    const root = await mkdtemp(join(tmpdir(), "zen-mcp-bridge-client-"));
    roots.add(root);
    await mkdir(join(root, "connection.json"));
    const client = new BridgeClient(root, { authTimeoutMs: 500 });
    clients.add(client);

    await expect(client.start()).rejects.toMatchObject({
      code: "BRIDGE_PROTOCOL_ERROR",
    });
    expect(client.getStatus()).toMatchObject({
      connected: false,
      startupError: {
        code: "BRIDGE_PROTOCOL_ERROR",
      },
    });
    await expect(
      client.request("snapshot", {}),
    ).rejects.toMatchObject({
      code: "BRIDGE_PROTOCOL_ERROR",
    });
    await expect(stat(join(root, "server.lock"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    await rm(join(root, "connection.json"), { recursive: true });
    await client.start();
    expect(client.getStatus()).toMatchObject({
      connected: false,
      startupError: null,
    });
    expect(
      (await stat(client.connectionFile)).isFile(),
    ).toBe(true);
  });

  it("rejects pending requests when the bridge disconnects", async () => {
    const { client, connection } = await startClient();
    const socket = await authenticate(client, connection);
    const received = once(socket, "message");
    const request = client.request("snapshot", {}, 5_000);
    await received;

    const rejected = request.catch((error: unknown) => error);
    socket.close();
    const error = await rejected;
    expect(error).toMatchObject({ code: "BRIDGE_UNAVAILABLE" });
    expect(error instanceof Error ? error.message : "").toContain("disconnected");
  });

  it("rotates the session nonce and invalidates IDs on reconnect", async () => {
    const { client, connection } = await startClient();
    const firstSocket = await authenticate(client, connection);
    const firstSession = client.currentSession;
    expect(firstSession).not.toBeNull();
    const firstTabId = new SessionModel(
      firstSession!.nonce,
      cloneSnapshotFixture(),
    ).tabs.keys().next().value as string;

    const received = once(firstSocket, "message");
    const pending = client.request("snapshot", {}, 5_000);
    await received;
    const rejected = pending.catch((error: unknown) => error);

    await authenticate(client, connection);
    const error = await rejected;
    expect(error).toMatchObject({ code: "BRIDGE_UNAVAILABLE" });
    expect(error instanceof Error ? error.message : "").toContain("reconnected");
    const secondSession = client.currentSession;
    expect(secondSession).not.toBeNull();
    expect(secondSession!.nonce).not.toBe(firstSession!.nonce);
    const secondModel = new SessionModel(
      secondSession!.nonce,
      cloneSnapshotFixture(),
    );
    expect(() => secondModel.requireTab(firstTabId)).toThrow(/Unknown tab identifier/);
  });
});
