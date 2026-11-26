import { describe, expect, it } from "vitest";
import { SessionModel } from "../src/state/session.js";
import { cloneSnapshotFixture } from "./fixtures.js";

describe("session group kinds", () => {
  it("normalizes ordinary groups and Zen folders without losing their kind", () => {
    const model = new SessionModel("group-kind-nonce", cloneSnapshotFixture());
    const ordinary = model.snapshot.groups.find(group => group.key === "group-one")!;
    const folder = model.snapshot.groups.find(group => group.key === "folder-one")!;

    expect(model.normalizedGroup(ordinary)).toMatchObject({
      kind: "group",
      title: "Work",
    });
    expect(model.normalizedGroup(folder)).toMatchObject({
      kind: "folder",
      title: "Planning",
    });
  });

  it("exposes folder membership as a folder in normalized tabs", () => {
    const model = new SessionModel("group-kind-nonce", cloneSnapshotFixture());
    const folderTab = model.snapshot.tabs.find(tab => tab.key === "tab-folder")!;

    expect(model.normalizedTab(folderTab).group).toMatchObject({
      kind: "folder",
      title: "Planning",
      collapsed: true,
    });
  });

  it("counts ordinary groups and folders separately per collection", () => {
    const model = new SessionModel("group-kind-nonce", cloneSnapshotFixture());
    const collections = model.listCollections();

    expect(collections.find(collection => collection.label === "Synced windows")).toMatchObject({
      groupCount: 1,
      folderCount: 1,
    });
    expect(collections.find(collection => collection.label === "Unsynced window 3")).toMatchObject({
      groupCount: 0,
      folderCount: 0,
    });
  });
});
