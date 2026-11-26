import type { ErrorCode } from "./types.js";

export class ZenMcpError extends Error {
  readonly code: ErrorCode;
  readonly details: unknown;

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "ZenMcpError";
    this.code = code;
    this.details = details;
  }
}

export function toZenMcpError(error: unknown): ZenMcpError {
  if (error instanceof ZenMcpError) {
    return error;
  }
  if (error instanceof Error) {
    return new ZenMcpError("BRIDGE_PROTOCOL_ERROR", error.message);
  }
  return new ZenMcpError("BRIDGE_PROTOCOL_ERROR", String(error));
}

export function errorPayload(error: unknown): Record<string, unknown> {
  const known = toZenMcpError(error);
  return {
    ok: false,
    error: {
      code: known.code,
      message: known.message,
      ...(known.details === undefined ? {} : { details: known.details }),
    },
  };
}
