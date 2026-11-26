import { describe, expect, it } from "vitest";
import type {
  BridgeClient,
  BridgeSession,
  BridgeStatus,
} from "../src/bridge/client.js";
import { ZenMcpService } from "../src/service.js";
import type {
  MutationOperation,
  MutationReport,
  RawSnapshot,
} from "../src/types.js";
import { cloneSnapshotFixture } from "./fixtures.js";

class ScopeBridge {
  readonly snapshotValue = cloneSnapshotFixture();
  readonly session: BridgeSession = {
    nonce: "scope-nonce",
    bridgeVersion: "0.1.0",
    zenVersion: "1.24b",
    profilePath: "/tmp/zen-profile",
    connectedAt: new Date(0).toISOString(),
  };

  get currentSession(): BridgeSession {
    return this.session;
  }

  getStatus(): BridgeStatus {
    return {
      connected: true,
      bridgeVersion: "0.1.0",
      zenVersion: "1.24b",
      profilePath: "/tmp/zen-profile",
      sessionNonce: this.session.nonce,
      warning: null,
      startupError: null,
    };
  }

  snapshot(): Promise<RawSnapshot> {
    return Promise.resolve(structuredClone(this.snapshotValue));
  }

  mutate(operation: MutationOperation): Promise<MutationReport> {
    if (operation.kind !== "update_group") {
      throw new Error(`Unexpected mutation: ${operation.kind}`);
    }
    const group = this.snapshotValue.groups.find(
      candidate =>
        candidate.collectionKey === operation.operation.collectionKey &&
        candidate.key === operation.operation.groupKey,
    )!;
    if (operation.operation.label !== undefined) {
      group.label = operation.operation.label;
    }
    this.snapshotValue.groups.find(group => group.key === "folder-one")!.label =
      "Unexpectedly changed folder";
    return Promise.resolve({
      kind: "update_group",
      succeeded: [],
      failed: [],
      unattempted: [],
      verifiedSnapshot: structuredClone(this.snapshotValue),
    });
  }
}

describe("mutation scope verification", () => {
  it("rejects an otherwise successful update that also changes a Zen folder", async () => {
    const bridge = new ScopeBridge();
    const service = new ZenMcpService(bridge as unknown as BridgeClient);
    const collectionId = (
      (await service.status()).collections as { collectionId: string }[]
    )[0]!.collectionId;
    const groups = (
      await service.listTabGroups({ collectionId })
    ).groups as { groupId: string; kind: string; title: string }[];
    const workGroup = groups.find(
      group => group.kind === "group" && group.title === "Work",
    )!;

    await expect(
      service.updateTabGroup({
        groupId: workGroup.groupId,
        title: "Renamed work",
      }),
    ).rejects.toMatchObject({
      code: "PARTIAL_APPLY",
      details: {
        operation: "update_group",
        verification:
          "Mutation changed unrelated Zen folder 'Planning'.",
      },
    });
  });
});
