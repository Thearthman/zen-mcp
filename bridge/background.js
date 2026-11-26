"use strict";

const PROTOCOL_VERSION = 1;
const BRIDGE_VERSION = "0.1.0";
let socket = null;
let reconnectTimer = null;
let backoffMs = 500;
let connecting = false;

function scheduleReconnect() {
  if (reconnectTimer !== null) {
    return;
  }
  const delay = Math.min(backoffMs, 10_000);
  backoffMs = Math.min(backoffMs * 2, 10_000);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connect();
  }, delay);
}

async function connect() {
  if (connecting || (socket && socket.readyState <= WebSocket.OPEN)) {
    return;
  }
  connecting = true;
  try {
    const [connection, snapshotEnvelope] = await Promise.all([
      browser.zenMcp.getConnection(),
      browser.zenMcp.snapshot(),
    ]);
    if (!connection || connection.protocol !== PROTOCOL_VERSION) {
      scheduleReconnect();
      return;
    }
    if (!snapshotEnvelope?.ok) {
      scheduleReconnect();
      return;
    }
    cachedIdentity = snapshotEnvelope.result;
    const candidate = new WebSocket(`ws://${connection.host}:${connection.port}`);
    socket = candidate;
    candidate.addEventListener("open", () => {
      if (socket !== candidate) {
        candidate.close();
        return;
      }
      backoffMs = 500;
      candidate.send(
        JSON.stringify({
          type: "hello",
          protocol: PROTOCOL_VERSION,
          token: connection.token,
          bridgeVersion: BRIDGE_VERSION,
          zenVersion: cachedIdentity.zenVersion,
          profilePath: cachedIdentity.profilePath,
        }),
      );
    });
    candidate.addEventListener("message", event => {
      void handleMessage(candidate, event.data);
    });
    candidate.addEventListener("close", () => {
      if (socket === candidate) {
        socket = null;
      }
      scheduleReconnect();
    });
    candidate.addEventListener("error", () => {
      candidate.close();
    });
  } catch {
    scheduleReconnect();
  } finally {
    connecting = false;
  }
}

let cachedIdentity = null;
async function handleMessage(ws, text) {
  if (socket !== ws) {
    return;
  }
  let request;
  try {
    request = JSON.parse(typeof text === "string" ? text : await text.text());
  } catch {
    ws.close(1008, "invalid request");
    return;
  }
  if (!request || request.type !== "request" || typeof request.id !== "string") {
    return;
  }
  let message;
  try {
    const envelope =
      request.method === "snapshot"
        ? await browser.zenMcp.snapshot()
        : request.method === "mutate"
          ? await browser.zenMcp.mutate(request.params)
          : {
              ok: false,
              error: {
                code: "BRIDGE_PROTOCOL_ERROR",
                message: `Unknown bridge method '${request.method}'.`,
              },
            };
    if (envelope && envelope.ok === false) {
      message = {
        type: "response",
        id: request.id,
        ok: false,
        error: envelope.error,
      };
    } else {
      const result =
        envelope && Object.prototype.hasOwnProperty.call(envelope, "result")
          ? envelope.result
          : envelope;
      message = { type: "response", id: request.id, ok: true, result };
      if (request.method === "snapshot") {
        cachedIdentity = result;
      }
    }
  } catch (error) {
    message = {
      type: "response",
      id: request.id,
      ok: false,
      error: {
        code: error?.code ?? "BRIDGE_PROTOCOL_ERROR",
        message: error?.message ?? String(error),
        ...(error?.details === undefined ? {} : { details: error.details }),
      },
    };
  }
  ws.send(JSON.stringify(message));
}

void connect();
