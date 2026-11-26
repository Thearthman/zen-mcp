import { describe, expect, it } from "vitest";
import {
  closeTabsSchema,
  createTabGroupSchema,
  groupColorSchema,
  rawSnapshotSchema,
  unpinTabsSchema,
} from "../src/schemas.js";
import {
  cloneSnapshotFixture,
  nestedFolderGroupSnapshotFixture,
  snapshotFixture,
} from "./fixtures.js";

describe("schemas", () => {
  it("accepts a complete bridge snapshot with explicit group kinds", () => {
    const snapshot = rawSnapshotSchema.parse(snapshotFixture());
    expect(snapshot.tabs).toHaveLength(8);
    expect(snapshot.groups.map(group => group.kind)).toEqual(["group", "folder"]);
  });

  it("accepts nested ordinary groups inside persistent folders", () => {
    const snapshot = rawSnapshotSchema.parse(nestedFolderGroupSnapshotFixture());
    expect(snapshot.groups.map(group => group.key)).toEqual(
      expect.arrayContaining(["outer-folder", "nested-group"]),
    );
  });

  it("requires a known group kind instead of inferring an ordinary group", () => {
    const missingKind = snapshotFixture();
    delete (missingKind.groups[0] as unknown as Record<string, unknown>).kind;
    expect(() => rawSnapshotSchema.parse(missingKind)).toThrow();

    const unknownKind = snapshotFixture();
    (unknownKind.groups[0] as unknown as Record<string, unknown>).kind =
      "tab-group";
    expect(() => rawSnapshotSchema.parse(unknownKind)).toThrow();
  });

  it("rejects unknown fields and invalid group colors", () => {
    expect(() =>
      createTabGroupSchema.parse({
        collectionId: "collection_12345678",
        spaceId: "space_12345678",
        tabIds: ["tab_12345678"],
        title: "Group",
        color: "magenta",
      }),
    ).toThrow();
    expect(groupColorSchema.options).toContain("blue");
  });

  it("rejects duplicate composite identities", () => {
    const duplicateSpace = cloneSnapshotFixture();
    duplicateSpace.spaces.push(structuredClone(duplicateSpace.spaces[0]!));
    expect(() => rawSnapshotSchema.parse(duplicateSpace)).toThrow(
      /Duplicate Space key/,
    );

    const duplicateTarget = cloneSnapshotFixture();
    duplicateTarget.tabs[0]!.targets.push(
      structuredClone(duplicateTarget.tabs[0]!.targets[0]!),
    );
    expect(() => rawSnapshotSchema.parse(duplicateTarget)).toThrow(
      /duplicate browser target/,
    );

    const duplicateMember = cloneSnapshotFixture();
    duplicateMember.groups[0]!.tabKeys.push("tab-a");
    expect(() => rawSnapshotSchema.parse(duplicateMember)).toThrow(
      /duplicate member/,
    );
  });

  it("rejects dangling Space, group, and split-view references", () => {
    const unknownGroup = cloneSnapshotFixture();
    unknownGroup.tabs[2]!.groupKey = "missing-group";
    expect(() => rawSnapshotSchema.parse(unknownGroup)).toThrow(
      /unknown tab group/,
    );

    const unknownSpace = cloneSnapshotFixture();
    unknownSpace.groups[0]!.spaceKey = "missing-space";
    expect(() => rawSnapshotSchema.parse(unknownSpace)).toThrow(
      /unknown Space/,
    );

    const brokenSplit = cloneSnapshotFixture();
    brokenSplit.tabs[3]!.splitViewKey = null;
    expect(() => rawSnapshotSchema.parse(brokenSplit)).toThrow(
      /inconsistent split-view/,
    );
  });

  it("requires ordinary group membership to agree in both directions", () => {
    const snapshot = cloneSnapshotFixture();
    snapshot.groups[0]!.tabKeys = ["tab-a"];
    expect(() => rawSnapshotSchema.parse(snapshot)).toThrow(
      /membership is inconsistent/,
    );
  });

  it("requires persistent folders to list every direct member tab", () => {
    const snapshot = cloneSnapshotFixture();
    snapshot.groups[1]!.tabKeys = [];
    expect(() => rawSnapshotSchema.parse(snapshot)).toThrow(
      /omits direct member tabs/,
    );
  });

  it("requires long preview confirmation tokens", () => {
    expect(() =>
      closeTabsSchema.parse({
        collectionId: "collection_12345678",
        tabIds: ["tab_12345678"],
        confirmationToken: "short",
      }),
    ).toThrow();
  });

  it("accepts explicit unpin tab selections and rejects unknown fields", () => {
    expect(
      unpinTabsSchema.parse({
        tabIds: ["tab_12345678"],
      }),
    ).toEqual({ tabIds: ["tab_12345678"] });
    expect(() =>
      unpinTabsSchema.parse({
        tabIds: ["tab_12345678"],
        collectionId: "collection_12345678",
      }),
    ).toThrow();
  });
});
