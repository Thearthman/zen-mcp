import { ZenMcpError } from "../errors.js";
import { PREVIEW_TTL_MS } from "../types.js";
import { randomSecret, sha256, stableStringify } from "../util.js";

export interface PreviewRecord<T> {
  token: string;
  operation: string;
  argumentHash: string;
  fingerprint: string;
  expiresAt: number;
  payload: T;
  consumedAt: number | null;
}

export class PreviewStore {
  private readonly records = new Map<string, PreviewRecord<unknown>>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  issue<T>(options: {
    operation: string;
    args: unknown;
    fingerprint: string;
    payload: T;
  }): { confirmationToken: string; expiresAt: string } {
    this.reap();
    const token = `preview_${randomSecret(32)}`;
    const record: PreviewRecord<T> = {
      token,
      operation: options.operation,
      argumentHash: sha256(options.args),
      fingerprint: options.fingerprint,
      expiresAt: this.now() + PREVIEW_TTL_MS,
      payload: options.payload,
      consumedAt: null,
    };
    this.records.set(token, record);
    return {
      confirmationToken: token,
      expiresAt: new Date(record.expiresAt).toISOString(),
    };
  }

  consume<T>(token: string, operation: string, args: unknown): PreviewRecord<T> {
    const record = this.records.get(token);
    if (!record) {
      throw new ZenMcpError(
        "INVALID_CONFIRMATION_TOKEN",
        "Unknown confirmation token. Re-run the preview operation.",
      );
    }
    if (record.consumedAt !== null) {
      throw new ZenMcpError(
        "PREVIEW_REPLAY",
        "This confirmation token was already used.",
      );
    }
    if (this.now() >= record.expiresAt) {
      throw new ZenMcpError(
        "PREVIEW_EXPIRED",
        "This confirmation token has expired. Re-run the preview operation.",
      );
    }
    if (record.operation !== operation || record.argumentHash !== sha256(args)) {
      throw new ZenMcpError(
        "INVALID_REQUEST",
        "Confirmation arguments do not match the preview.",
      );
    }
    record.consumedAt = this.now();
    return record as PreviewRecord<T>;
  }

  assertCurrentFingerprint(record: PreviewRecord<unknown>, current: string): void {
    if (record.fingerprint !== current) {
      throw new ZenMcpError(
        "STALE_PREVIEW",
        "Relevant browser state changed after the preview. Run discovery and preview again.",
      );
    }
  }

  private reap(): void {
    const cutoff = this.now() - PREVIEW_TTL_MS * 10;
    for (const [token, record] of this.records) {
      if (record.expiresAt < cutoff) {
        this.records.delete(token);
      }
    }
  }
}

export function previewArgumentHash(args: unknown): string {
  return sha256(stableStringify(args));
}
