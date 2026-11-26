import { describe, expect, it } from "vitest";
import { ZenMcpError } from "../src/errors.js";
import { PreviewStore } from "../src/state/preview.js";
import { PREVIEW_TTL_MS } from "../src/types.js";

describe("preview tokens", () => {
  it("binds arguments, expires, and rejects replay", () => {
    let now = 1_000;
    const store = new PreviewStore(() => now);
    const { confirmationToken, expiresAt } = store.issue({
      operation: "move_tabs",
      args: { tabIds: ["a"], destinationSpaceId: "b" },
      fingerprint: "fingerprint",
      payload: { kind: "move" },
    });
    expect(new Date(expiresAt).getTime()).toBe(now + PREVIEW_TTL_MS);
    expect(() =>
      store.consume(confirmationToken, "move_tabs", {
        tabIds: ["other"],
        destinationSpaceId: "b",
      }),
    ).toThrow(ZenMcpError);
    const record = store.consume(confirmationToken, "move_tabs", {
      tabIds: ["a"],
      destinationSpaceId: "b",
    });
    expect(record.consumedAt).toBe(now);
    expect(() =>
      store.consume(confirmationToken, "move_tabs", {
        tabIds: ["a"],
        destinationSpaceId: "b",
      }),
    ).toThrow(/already used/);
    now += PREVIEW_TTL_MS;
  });

  it("reports stale fingerprints and expiry distinctly", () => {
    let now = 10_000;
    const store = new PreviewStore(() => now);
    const { confirmationToken } = store.issue({
      operation: "close_tabs",
      args: { tabIds: ["a"] },
      fingerprint: "old",
      payload: { kind: "close" },
    });
    const record = store.consume(confirmationToken, "close_tabs", { tabIds: ["a"] });
    expect(() => store.assertCurrentFingerprint(record, "new")).toThrow(/state changed/);

    const second = store.issue({
      operation: "close_tabs",
      args: { tabIds: ["b"] },
      fingerprint: "same",
      payload: { kind: "close" },
    });
    now += PREVIEW_TTL_MS;
    expect(() =>
      store.consume(second.confirmationToken, "close_tabs", { tabIds: ["b"] }),
    ).toThrow(/expired/);
  });
});
