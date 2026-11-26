import { describe, expect, it } from "vitest";
import { ZenMcpError } from "../src/errors.js";
import { SessionModel } from "../src/state/session.js";
import { cloneSnapshotFixture } from "./fixtures.js";

describe("session model", () => {
  it("deduplicates mirrored tabs and reports every window", () => {
    const model = new SessionModel("nonce-one", cloneSnapshotFixture());
    const mirrored = model.snapshot.tabs.find(tab => tab.key === "tab-a");
    expect(mirrored).toBeDefined();
    const normalized = model.normalizedTab(mirrored!);
    expect(normalized.tabId).toMatch(/^tab_nonce-one_/);
    expect(normalized.mirrorCount).toBe(2);
    expect(normalized.windowIds).toEqual([1, 2]);
    expect(model.listCollections()).toHaveLength(2);
  });

  it("invalidates all public IDs after a session nonce change", () => {
    const snapshot = cloneSnapshotFixture();
    const first = new SessionModel("nonce-one", snapshot);
    const oldTabId = first.normalizedTab(snapshot.tabs[0]!).tabId;
    const second = new SessionModel("nonce-two", snapshot);
    expect(() => second.requireTab(oldTabId)).toThrow(ZenMcpError);
  });

  it("changes preview fingerprints when selected collection state changes", () => {
    const firstSnapshot = cloneSnapshotFixture();
    const first = new SessionModel("nonce", firstSnapshot);
    const before = first.fingerprintForCollectionKeys(["synced"]);
    firstSnapshot.tabs[0]!.title = "Changed";
    const after = new SessionModel("nonce", firstSnapshot).fingerprintForCollectionKeys([
      "synced",
    ]);
    expect(after).not.toBe(before);

    const unrelated = new SessionModel("nonce", cloneSnapshotFixture());
    const unrelatedBefore = unrelated.fingerprintForCollectionKeys(["synced"]);
    unrelated.snapshot.tabs.at(-1)!.title = "Other collection";
    expect(unrelated.fingerprintForCollectionKeys(["synced"])).toBe(unrelatedBefore);
  });

  it("rejects duplicate composite keys before exposing ambiguous IDs", () => {
    const fixtures: Array<[string, (snapshot: ReturnType<typeof cloneSnapshotFixture>) => void]> = [
      [
        "collection",
        snapshot => {
          snapshot.collections.push(structuredClone(snapshot.collections[0]!));
        },
      ],
      [
        "Space",
        snapshot => {
          snapshot.spaces.push(structuredClone(snapshot.spaces[0]!));
        },
      ],
      [
        "tab",
        snapshot => {
          snapshot.tabs.push(structuredClone(snapshot.tabs[0]!));
        },
      ],
      [
        "tab group",
        snapshot => {
          snapshot.groups.push(structuredClone(snapshot.groups[0]!));
        },
      ],
    ];

    for (const [kind, duplicate] of fixtures) {
      const snapshot = cloneSnapshotFixture();
      duplicate(snapshot);
      expect(() => new SessionModel("duplicate-nonce", snapshot)).toThrow(
        new RegExp(`Duplicate ${kind} key`),
      );
    }
  });

  it("fails normalization when a group references a missing member tab", () => {
    const snapshot = cloneSnapshotFixture();
    snapshot.tabs = snapshot.tabs.filter(tab => tab.key !== "tab-b");
    const model = new SessionModel("missing-member-nonce", snapshot);
    const group = snapshot.groups.find(candidate => candidate.key === "group-one")!;

    expect(() => model.normalizedGroup(group)).toThrow(
      /references an unknown tab 'tab-b'/,
    );
  });
});
