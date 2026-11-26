import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { join } from "node:path";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { z } from "zod";
import { toZenMcpError, ZenMcpError } from "../errors.js";
import { ServerLock } from "../lock.js";
import { rawSnapshotSchema } from "../schemas.js";
import type {
  BridgeHello,
  BridgeRequest,
  BridgeResponse,
  ErrorCode,
  MutationOperation,
  MutationReport,
  RawSnapshot,
} from "../types.js";
import { PROTOCOL_VERSION } from "../types.js";
import {
  ensurePrivateDirectory,
  randomSecret,
  removeIfExists,
  sha256,
  writePrivateFile,
} from "../util.js";
import { versionWarning } from "../versions.js";

interface ConnectionFile {
  protocol: number;
  host: "127.0.0.1";
  port: number;
  token: string;
  createdAt: string;
}

export interface BridgeSession {
  nonce: string;
  bridgeVersion: string;
  zenVersion: string;
  profilePath: string;
  connectedAt: string;
}

export interface BridgeStatus {
  connected: boolean;
  bridgeVersion: string | null;
  zenVersion: string | null;
  profilePath: string | null;
  sessionNonce: string | null;
  warning: string | null;
  startupError: {
    code: ErrorCode;
    message: string;
  } | null;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const helloSchema = z
  .object({
    type: z.literal("hello"),
    protocol: z.number().int(),
    token: z.string(),
    bridgeVersion: z.string(),
    zenVersion: z.string(),
    profilePath: z.string(),
  })
  .strict();

const responseSchema = z
  .object({
    type: z.literal("response"),
    id: z.string(),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: z
      .object({
        code: z.string(),
        message: z.string(),
        details: z.unknown().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

function rawDataToString(data: RawData): string {
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  return Buffer.from(data as ArrayBuffer).toString("utf8");
}

function tokenMatches(actual: string, expected: string): boolean {
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export class BridgeClient {
  readonly stateDir: string;
  readonly connectionFile: string;
  private readonly lock: ServerLock;
  private readonly token = randomSecret();
  private httpServer: Server | null = null;
  private wsServer: WebSocketServer | null = null;
  private socket: WebSocket | null = null;
  private pending = new Map<string, PendingRequest>();
  private session: BridgeSession | null = null;
  private sessionListener: (() => void) | null = null;
  private startupError: BridgeStatus["startupError"] = null;
  private ownsConnectionFile = false;
  private started = false;
  private stopping = false;
  private readonly authTimeoutMs: number;

  constructor(
    stateDir: string,
    options: { authTimeoutMs?: number } = {},
  ) {
    this.stateDir = stateDir;
    this.connectionFile = join(stateDir, "connection.json");
    this.lock = new ServerLock(stateDir);
    this.authTimeoutMs = options.authTimeoutMs ?? 8_000;
  }

  setSessionListener(listener: () => void): void {
    this.sessionListener = listener;
  }

  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.startupError = null;
    try {
      await this.lock.acquire();
      await ensurePrivateDirectory(this.stateDir);

      this.wsServer = new WebSocketServer({
        noServer: true,
        maxPayload: 16 * 1024 * 1024,
        perMessageDeflate: false,
      });
      this.httpServer = createServer((_request, response) => {
        response.writeHead(404).end();
      });
      this.httpServer.on("upgrade", (request, socket, head) => {
        if (!this.isLoopbackRequest(request)) {
          socket.destroy();
          return;
        }
        this.wsServer?.handleUpgrade(request, socket, head, websocket => {
          this.wsServer?.emit("connection", websocket, request);
        });
      });
      this.wsServer.on("connection", (socket, request) => {
        this.handleConnection(socket, request);
      });

      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => reject(error);
        this.httpServer?.once("error", onError);
        this.httpServer?.listen(0, "127.0.0.1", () => {
          this.httpServer?.off("error", onError);
          resolve();
        });
      });

      const address = this.httpServer.address();
      if (!address || typeof address === "string") {
        throw new ZenMcpError(
          "BRIDGE_PROTOCOL_ERROR",
          "Could not start loopback listener.",
        );
      }
      const contents: ConnectionFile = {
        protocol: PROTOCOL_VERSION,
        host: "127.0.0.1",
        port: address.port,
        token: this.token,
        createdAt: new Date().toISOString(),
      };
      await writePrivateFile(
        this.connectionFile,
        `${JSON.stringify(contents, null, 2)}\n`,
      );
      this.ownsConnectionFile = true;
      this.started = true;
    } catch (error) {
      const startupError = toZenMcpError(error);
      this.startupError = {
        code: startupError.code,
        message: startupError.message,
      };
      await this.releaseResources();
      throw startupError;
    }
  }

  private isLoopbackRequest(request: IncomingMessage): boolean {
    const remote = request.socket.remoteAddress;
    return remote === "127.0.0.1" || remote === "::ffff:127.0.0.1" || remote === "::1";
  }

  private handleConnection(socket: WebSocket, request: IncomingMessage): void {
    if (!this.isLoopbackRequest(request)) {
      socket.close(1008, "loopback only");
      return;
    }

    let authenticated = false;
    const timeout = setTimeout(() => {
      if (!authenticated) {
        socket.close(1008, "authentication timeout");
      }
    }, this.authTimeoutMs);

    socket.on("message", data => {
      if (!authenticated) {
        try {
          const hello = helloSchema.parse(JSON.parse(rawDataToString(data)));
          if (hello.protocol !== PROTOCOL_VERSION) {
            throw new ZenMcpError(
              "BRIDGE_PROTOCOL_ERROR",
              `Bridge protocol ${hello.protocol} is not supported; expected ${PROTOCOL_VERSION}.`,
            );
          }
          if (!tokenMatches(hello.token, this.token)) {
            throw new ZenMcpError("BRIDGE_PROTOCOL_ERROR", "Bridge authentication failed.");
          }
          authenticated = true;
          clearTimeout(timeout);
          this.activateSocket(socket, hello);
        } catch (error) {
          socket.close(1008, error instanceof Error ? error.message.slice(0, 100) : "invalid hello");
        }
        return;
      }
      this.handleResponse(socket, rawDataToString(data));
    });
    socket.on("error", () => {
      // The close handler performs cleanup.
    });
    socket.on("close", () => {
      clearTimeout(timeout);
      if (authenticated && this.socket === socket) {
        this.deactivateSocket();
      }
    });
  }

  private activateSocket(socket: WebSocket, hello: BridgeHello): void {
    const previous = this.socket;
    if (previous && previous !== socket) {
      previous.close(1012, "replaced by bridge reconnect");
    }
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(
        new ZenMcpError("BRIDGE_UNAVAILABLE", "Bridge reconnected during the request."),
      );
    }
    this.pending.clear();
    this.socket = socket;
    this.session = {
      nonce: sha256(`${randomSecret()}:${hello.bridgeVersion}:${Date.now()}`).slice(0, 24),
      bridgeVersion: hello.bridgeVersion,
      zenVersion: hello.zenVersion,
      profilePath: hello.profilePath,
      connectedAt: new Date().toISOString(),
    };
    this.sessionListener?.();
  }

  private deactivateSocket(): void {
    this.socket = null;
    this.session = null;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new ZenMcpError("BRIDGE_UNAVAILABLE", "Zen bridge disconnected."));
    }
    this.pending.clear();
    this.sessionListener?.();
  }

  private handleResponse(socket: WebSocket, text: string): void {
    if (socket !== this.socket) {
      return;
    }
    let response: BridgeResponse;
    try {
      response = responseSchema.parse(JSON.parse(text)) as BridgeResponse;
    } catch {
      socket.close(1008, "invalid bridge response");
      return;
    }
    const pending = this.pending.get(response.id);
    if (!pending) {
      return;
    }
    this.pending.delete(response.id);
    clearTimeout(pending.timer);
    if (response.ok) {
      pending.resolve(response.result);
      return;
    }
    const code = response.error?.code ?? "BRIDGE_PROTOCOL_ERROR";
    pending.reject(
      new ZenMcpError(
        code,
        response.error?.message ?? "Bridge request failed.",
        response.error?.details,
      ),
    );
  }

  get currentSession(): BridgeSession | null {
    return this.session;
  }

  getStatus(): BridgeStatus {
    return {
      connected: this.socket?.readyState === WebSocket.OPEN && this.session !== null,
      bridgeVersion: this.session?.bridgeVersion ?? null,
      zenVersion: this.session?.zenVersion ?? null,
      profilePath: this.session?.profilePath ?? null,
      sessionNonce: this.session?.nonce ?? null,
      warning: this.session ? versionWarning(this.session.zenVersion) : null,
      startupError: this.startupError,
    };
  }

  async request<T>(method: string, params: unknown, timeoutMs = 15_000): Promise<T> {
    if (this.startupError) {
      throw new ZenMcpError(
        this.startupError.code,
        this.startupError.message,
      );
    }
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN || !this.session) {
      throw new ZenMcpError(
        "BRIDGE_UNAVAILABLE",
        "Zen bridge is not connected. Start Zen with the zen-mcp bridge installed, then retry.",
      );
    }
    const id = randomSecret(12);
    const request: BridgeRequest = { type: "request", id, method, params };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new ZenMcpError("BRIDGE_UNAVAILABLE", `Bridge request '${method}' timed out.`),
        );
      }, timeoutMs);
      this.pending.set(id, {
        resolve: value => resolve(value as T),
        reject,
        timer,
      });
      socket.send(JSON.stringify(request), error => {
        if (!error) {
          return;
        }
        const pending = this.pending.get(id);
        if (pending) {
          this.pending.delete(id);
          clearTimeout(pending.timer);
          reject(
            new ZenMcpError("BRIDGE_UNAVAILABLE", "Could not send request to Zen bridge.", {
              cause: error.message,
            }),
          );
        }
      });
    });
  }

  async snapshot(): Promise<RawSnapshot> {
    return rawSnapshotSchema.parse(await this.request("snapshot", {}));
  }

  async mutate(operation: MutationOperation): Promise<MutationReport> {
    const warning = versionWarning(this.session?.zenVersion);
    if (warning) {
      throw new ZenMcpError("UNSUPPORTED_ZEN_VERSION", warning);
    }
    return this.request<MutationReport>("mutate", operation, 30_000);
  }

  async stop(): Promise<void> {
    if (this.stopping) {
      return;
    }
    this.stopping = true;
    try {
      await this.releaseResources();
      this.started = false;
    } finally {
      this.stopping = false;
    }
  }

  private async releaseResources(): Promise<void> {
    this.socket?.terminate();
    this.socket = null;
    this.session = null;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new ZenMcpError("BRIDGE_UNAVAILABLE", "Server stopped."));
    }
    this.pending.clear();

    const wsServer = this.wsServer;
    const httpServer = this.httpServer;
    this.wsServer = null;
    this.httpServer = null;

    if (wsServer) {
      for (const socket of wsServer.clients) {
        socket.terminate();
      }
      await new Promise<void>(resolve => {
        try {
          wsServer.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
    if (httpServer) {
      await new Promise<void>(resolve => {
        try {
          httpServer.close(() => resolve());
        } catch {
          resolve();
        }
        httpServer.closeAllConnections();
      });
    }

    const cleanup = this.ownsConnectionFile
      ? removeIfExists(this.connectionFile)
      : Promise.resolve();
    this.ownsConnectionFile = false;
    await Promise.allSettled([cleanup, this.lock.release()]);
  }
}
