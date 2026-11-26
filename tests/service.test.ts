import { describe, expect, it } from "vitest";
import type { BridgeClient, BridgeSession, BridgeStatus } from "../src/bridge/client.js";
import { ZenMcpError } from "../src/errors.js";
import { ZenMcpService } from "../src/service.js";
import type {
  MutationOperation,
  MutationReport,
  RawSnapshot,
  TabOutline,
} from "../src/types.js";
import {
  cloneSnapshotFixture,
  nestedFolderGroupSnapshotFixture,
} from "./fixtures.js";

class FakeBridge {
  snapshotValue: RawSnapshot;
  mutationCalls = 0;
  private nextGroup = 1;
  readonly session: BridgeSession = {
    nonce: "fake-nonce",
    bridgeVersion: "0.1.0",
    zenVersion: "1.24b",
    profilePath: "/tmp/zen-profile",
    connectedAt: new Date(0).toISOString(),
  };

  constructor(snapshotValue: RawSnapshot = cloneSnapshotFixture()) {
    this.snapshotValue = snapshotValue;
  }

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
    this.mutationCalls += 1;
    let createdResource: MutationReport["createdResource"];
    switch (operation.kind) {
      case "create_space": {
        const key = `created-space-${this.snapshotValue.spaces.length}`;
        this.snapshotValue.spaces.push({
          key,
          collectionKey: operation.operation.collectionKey,
          name: operation.operation.name,
          icon: operation.operation.icon,
          order: this.snapshotValue.spaces.length,
          active: false,
          containerTabId: 0,
        });
        createdResource = { kind: "space", key };
        break;
      }
      case "create_group": {
        const key = `created-group-${this.nextGroup++}`;
        const firstTarget = operation.operation.targets[0]!;
        const firstTab = this.snapshotValue.tabs.find(
          tab =>
            tab.collectionKey === firstTarget.collectionKey &&
            tab.key === firstTarget.tabKey,
        )!;
        this.snapshotValue.groups.push({
          key,
          collectionKey: operation.operation.collectionKey,
          windowId: firstTab.targets[0]!.windowId,
          spaceKey: operation.operation.spaceKey,
          kind: "group",
          label: operation.operation.label,
          color: operation.operation.color,
          collapsed: false,
          pinned: false,
          tabKeys: operation.operation.targets.map(target => target.tabKey),
        });
        for (const target of operation.operation.targets) {
          const tab = this.findTab(target);
          if (tab) {
            tab.groupKey = key;
          }
        }
        createdResource = { kind: "group", key };
        break;
      }
      case "update_group": {
        const group = this.snapshotValue.groups.find(
          candidate =>
            candidate.collectionKey === operation.operation.collectionKey &&
            candidate.key === operation.operation.groupKey,
        )!;
        if (operation.operation.label !== undefined) {
          group.label = operation.operation.label;
        }
        if (operation.operation.color !== undefined) {
          group.color = operation.operation.color;
        }
        if (operation.operation.collapsed !== undefined) {
          group.collapsed = operation.operation.collapsed;
        }
        for (const target of operation.operation.addTargets ?? []) {
          const tab = this.findTab(target);
          if (tab) {
            tab.groupKey = group.key;
          }
          if (!group.tabKeys.includes(target.tabKey)) {
            group.tabKeys.push(target.tabKey);
          }
        }
        for (const target of operation.operation.removeTargets ?? []) {
          const tab = this.findTab(target);
          if (tab) {
            tab.groupKey = null;
          }
          group.tabKeys = group.tabKeys.filter(key => key !== target.tabKey);
        }
        break;
      }
      case "ungroup": {
        for (const target of operation.operation.targets) {
          const tab = this.findTab(target);
          if (tab) {
            tab.groupKey = null;
          }
        }
        const keys = new Set(
          operation.operation.targets.map(target => target.tabKey),
        );
        for (const group of this.snapshotValue.groups) {
          group.tabKeys = group.tabKeys.filter(key => !keys.has(key));
        }
        break;
      }
      case "unpin": {
        for (const target of operation.operation.targets) {
          const tab = this.findTab(target);
          if (tab) {
            tab.pinned = false;
            if (tab.groupKey) {
              const group = this.snapshotValue.groups.find(
                candidate =>
                  candidate.collectionKey === target.collectionKey &&
                  candidate.key === tab.groupKey,
              );
              if (group) {
                group.pinned = false;
              }
            }
          }
        }
        break;
      }
      case "move": {
        for (const target of operation.operation.targets) {
          const tab = this.findTab(target);
          if (tab) {
            tab.spaceKey = operation.operation.destinationSpaceKey;
            tab.spaceName =
              this.snapshotValue.spaces.find(
                space =>
                  space.collectionKey === tab.collectionKey &&
                  space.key === operation.operation.destinationSpaceKey,
              )?.name ?? null;
          }
          for (const group of this.snapshotValue.groups) {
            if (
              group.collectionKey === target.collectionKey &&
              group.tabKeys.includes(target.tabKey)
            ) {
              group.spaceKey = operation.operation.destinationSpaceKey;
            }
          }
        }
        break;
      }
      case "close": {
        const closing = new Set(
          operation.operation.targets.map(
            target => `${target.collectionKey}\0${target.tabKey}`,
          ),
        );
        this.snapshotValue.tabs = this.snapshotValue.tabs.filter(
          tab => !closing.has(`${tab.collectionKey}\0${tab.key}`),
        );
        break;
      }
    }
    const targets =
      operation.kind === "create_space"
        ? []
        : "targets" in operation.operation
          ? operation.operation.targets
          : [
              ...(operation.operation.addTargets ?? []),
              ...(operation.operation.removeTargets ?? []),
            ];
    return Promise.resolve({
      kind: operation.kind,
      succeeded: targets.map(target => target.tabKey),
      failed: [],
      unattempted: [],
      ...(createdResource ? { createdResource } : {}),
      verifiedSnapshot: structuredClone(this.snapshotValue),
    });
  }

  private findTab(target: {
    collectionKey: string;
    tabKey: string;
  }): RawSnapshot["tabs"][number] | undefined {
    return this.snapshotValue.tabs.find(
      candidate =>
        candidate.collectionKey === target.collectionKey &&
        candidate.key === target.tabKey,
    );
  }
}

function serviceWithFake(
  snapshotValue?: RawSnapshot,
): { bridge: FakeBridge; service: ZenMcpService } {
  const bridge = new FakeBridge(snapshotValue);
  const service = new ZenMcpService(bridge as unknown as BridgeClient);
  return { bridge, service };
}

async function findIds(service: ZenMcpService): Promise<{
  collectionId: string;
  unsyncedCollectionId: string;
  spaceOneId: string;
  spaceTwoId: string;
  tabIds: Record<string, string>;
}> {
  const collections = await service.status();
  const collectionList = collections.collections as {
    collectionId: string;
    synced: boolean;
  }[];
  const collectionId = collectionList.find(collection => collection.synced)!.collectionId;
  const unsyncedCollectionId = collectionList.find(collection => !collection.synced)!
    .collectionId;
  const spaces = (await service.listSpaces({ collectionId })).spaces as {
    spaceId: string;
    name: string;
  }[];
  const tabs = (await service.listTabs({ collectionId, placeholder: true })).tabs as {
    tabId: string;
    title: string;
    collectionId: string;
  }[];
  const allTabs = (await service.listTabs({ placeholder: true })).tabs as {
    tabId: string;
    title: string;
  }[];
  return {
    collectionId,
    unsyncedCollectionId,
    spaceOneId: spaces.find(space => space.name === "One")!.spaceId,
    spaceTwoId: spaces.find(space => space.name === "Two")!.spaceId,
    tabIds: Object.fromEntries(
      [...tabs, ...allTabs].map(tab => [tab.title, tab.tabId]),
    ),
  };
}

async function expectFolderMembershipError(
  operation: Promise<unknown>,
): Promise<void> {
  let caught: unknown;
  try {
    await operation;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ZenMcpError);
  expect(caught).toMatchObject({ code: "GROUP_MEMBERSHIP" });
  expect((caught as ZenMcpError).message).toMatch(
    /Zen folders.*ordinary tab groups/,
  );
}

async function expectPinnedGroupMembershipError(
  operation: Promise<unknown>,
): Promise<void> {
  let caught: unknown;
  try {
    await operation;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ZenMcpError);
  expect(caught).toMatchObject({ code: "GROUP_MEMBERSHIP" });
  expect((caught as ZenMcpError).message).toContain(
    "Pinned tabs cannot be members",
  );
}

describe("MCP service safety", () => {
  it("reports bridge startup failure through status", async () => {
    const bridge = {
      getStatus: () => ({
        connected: false,
        bridgeVersion: null,
        zenVersion: null,
        profilePath: null,
        sessionNonce: null,
        warning: null,
        startupError: {
          code: "SERVER_ALREADY_RUNNING",
          message: "Another zen-mcp server is already running.",
        },
      }),
    };
    const service = new ZenMcpService(bridge as unknown as BridgeClient);

    await expect(service.status()).resolves.toMatchObject({
      bridgeConnected: false,
      startupError: {
        code: "SERVER_ALREADY_RUNNING",
        message: "Another zen-mcp server is already running.",
      },
      warning: "Another zen-mcp server is already running.",
    });
  });

  it("filters placeholder tabs by default and keeps mirrored tabs deduplicated", async () => {
    const { service } = serviceWithFake();
    const result = await service.listTabs({ placeholder: false });
    const tabs = result.tabs as { title: string; mirrorCount: number }[];
    expect(tabs.some(tab => tab.title === "New tab")).toBe(false);
    expect(tabs.find(tab => tab.title === "Alpha")?.mirrorCount).toBe(2);
  });

  it("rejects cross-collection selections with zero mutations", async () => {
    const { bridge, service } = serviceWithFake();
    const ids = await findIds(service);
    await expect(
      service.moveTabs({
        collectionId: ids.collectionId,
        tabIds: [ids.tabIds.Alpha!, ids.tabIds.Loose!],
        destinationSpaceId: ids.spaceTwoId,
      }),
    ).rejects.toMatchObject({ code: "CROSS_COLLECTION" });
    expect(bridge.mutationCalls).toBe(0);
  });

  it("rejects partial tab groups and essential tabs before mutation", async () => {
    const { bridge, service } = serviceWithFake();
    const ids = await findIds(service);
    await expect(
      service.moveTabs({
        collectionId: ids.collectionId,
        tabIds: [ids.tabIds.Alpha!],
        destinationSpaceId: ids.spaceTwoId,
      }),
    ).rejects.toMatchObject({ code: "GROUP_MEMBERSHIP" });
    await expect(
      service.closeTabs({
        collectionId: ids.collectionId,
        tabIds: [ids.tabIds.Essentials!],
      }),
    ).rejects.toMatchObject({ code: "PROTECTED_TAB" });
    expect(bridge.mutationCalls).toBe(0);
  });

  it("reports ordinary groups and Zen folders as distinct kinds and counts", async () => {
    const { service } = serviceWithFake();
    const ids = await findIds(service);
    const status = await service.status();
    const collection = (
      status.collections as {
        collectionId: string;
        groupCount: number;
        folderCount: number;
      }[]
    ).find(candidate => candidate.collectionId === ids.collectionId);
    expect(collection).toMatchObject({ groupCount: 1, folderCount: 1 });

    const listed = await service.listTabGroups({
      collectionId: ids.collectionId,
    });
    expect(listed).toMatchObject({ groupCount: 1, folderCount: 1 });
    expect(listed.groups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ title: "Work", kind: "group" }),
        expect.objectContaining({ title: "Planning", kind: "folder" }),
      ]),
    );

    const tabs = (
      await service.listTabs({
        collectionId: ids.collectionId,
        placeholder: true,
      })
    ).tabs as {
      title: string;
      group: { kind: string } | null;
    }[];
    expect(tabs.find(tab => tab.title === "Folder child")?.group).toMatchObject({
      kind: "folder",
    });
  });

  it("returns a hierarchical outline alongside the flat tab array", async () => {
    const { service } = serviceWithFake(
      nestedFolderGroupSnapshotFixture(),
    );
    const ids = await findIds(service);
    const result = await service.listTabs({
      collectionId: ids.collectionId,
      placeholder: true,
    });
    const tabs = result.tabs as { title: string }[];
    const outline = result.outline as TabOutline;
    const collection = outline.collections.find(
      candidate => candidate.collectionId === ids.collectionId,
    )!;
    const space = collection.spaces.find(
      candidate => candidate.spaceId === ids.spaceOneId,
    )!;

    expect(tabs.map(tab => tab.title)).toContain("Nested group child");
    const workGroup = space.groups.find(group => group.title === "Work")!;
    expect(workGroup.kind).toBe("group");
    expect(workGroup.tabs.map(tab => tab.title)).toEqual(["Alpha", "Beta"]);
    const outerFolder = space.folders.find(
      folder => folder.title === "Outer folder",
    )!;
    expect(outerFolder.kind).toBe("folder");
    expect(outerFolder.groups).toHaveLength(1);
    expect(outerFolder.groups[0]).toMatchObject({
      kind: "group",
      title: "Nested work",
    });
    expect(outerFolder.groups[0]?.tabs.map(tab => tab.title)).toEqual([
      "Nested group child",
    ]);
    expect(outerFolder.tabs).toEqual([]);
    expect(
      outerFolder.folders
        .find(folder => folder.title === "Planning")
        ?.tabs.map(tab => tab.title),
    ).toEqual(["Folder child"]);
  });

  it("keeps grouped tabs out of the outline when filtering for ungrouped tabs", async () => {
    const { service } = serviceWithFake(
      nestedFolderGroupSnapshotFixture(),
    );
    const ids = await findIds(service);
    const result = await service.listTabs({
      collectionId: ids.collectionId,
      grouped: false,
      placeholder: true,
    });
    const outline = result.outline as TabOutline;
    const collection = outline.collections.find(
      candidate => candidate.collectionId === ids.collectionId,
    )!;

    expect(collection.spaces.flatMap(space => space.groups)).toEqual([]);
    expect(collection.spaces.flatMap(space => space.folders)).toEqual([]);
    expect(
      collection.spaces.flatMap(space => space.ungroupedTabs),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ title: "Gamma", group: null }),
        expect.objectContaining({ title: "Delta", group: null }),
        expect.objectContaining({ title: "New tab", group: null }),
      ]),
    );
  });

  it("rejects Zen-folder create, update, and ungroup targets before mutation", async () => {
    const { bridge, service } = serviceWithFake();
    const ids = await findIds(service);
    const listed = await service.listTabGroups({
      collectionId: ids.collectionId,
    });
    const folder = (
      listed.groups as { groupId: string; kind: string; title: string }[]
    ).find(group => group.kind === "folder")!;

    await expectFolderMembershipError(
      service.createTabGroup({
        collectionId: ids.collectionId,
        spaceId: ids.spaceOneId,
        tabIds: [ids.tabIds["Folder child"]!],
        title: "Not a folder",
      }),
    );
    await expectFolderMembershipError(
      service.updateTabGroup({
        groupId: folder.groupId,
        title: "Renamed folder",
      }),
    );
    await expectFolderMembershipError(
      service.ungroupTabs({
        tabIds: [ids.tabIds["Folder child"]!],
      }),
    );
    await expectFolderMembershipError(
      service.unpinTabs({
        tabIds: [ids.tabIds["Folder child"]!],
      }),
    );
    expect(bridge.mutationCalls).toBe(0);
  });

  it("rejects creating a new group from an existing ordinary group", async () => {
    const { bridge, service } = serviceWithFake();
    const ids = await findIds(service);

    await expect(
      service.createTabGroup({
        collectionId: ids.collectionId,
        spaceId: ids.spaceOneId,
        tabIds: [ids.tabIds.Alpha!, ids.tabIds.Beta!],
        title: "Replacement group",
      }),
    ).rejects.toMatchObject({ code: "GROUP_MEMBERSHIP" });
    expect(bridge.mutationCalls).toBe(0);
  });

  it("rejects pinned members when creating or extending an ordinary group before mutation", async () => {
    const snapshot = cloneSnapshotFixture();
    const pinned = snapshot.tabs.find(tab => tab.title === "Beta")!;
    pinned.groupKey = null;
    snapshot.groups.find(group => group.key === "group-one")!.tabKeys = [
      "tab-a",
    ];
    const { bridge, service } = serviceWithFake(snapshot);
    const ids = await findIds(service);
    const listed = await service.listTabGroups({
      collectionId: ids.collectionId,
    });
    const workGroup = (
      listed.groups as { groupId: string; title: string }[]
    ).find(group => group.title === "Work")!;

    await expectPinnedGroupMembershipError(
      service.createTabGroup({
        collectionId: ids.collectionId,
        spaceId: ids.spaceOneId,
        tabIds: [ids.tabIds.Beta!],
        title: "Hidden by pinned tab",
      }),
    );
    await expectPinnedGroupMembershipError(
      service.updateTabGroup({
        groupId: workGroup.groupId,
        addTabIds: [ids.tabIds.Beta!],
      }),
    );

    expect(bridge.mutationCalls).toBe(0);
  });

  it("allows recovery operations on an existing ordinary group with a pinned member", async () => {
    const { bridge, service } = serviceWithFake();
    const ids = await findIds(service);
    const listed = await service.listTabGroups({
      collectionId: ids.collectionId,
    });
    const workGroup = (
      listed.groups as { groupId: string; title: string }[]
    ).find(group => group.title === "Work")!;

    const update = await service.updateTabGroup({
      groupId: workGroup.groupId,
      removeTabIds: [ids.tabIds.Beta!],
    });
    expect(update.status).toBe("applied");

    const ungroup = await service.ungroupTabs({
      tabIds: [ids.tabIds.Alpha!],
    });
    expect(ungroup.status).toBe("applied");
    expect(bridge.mutationCalls).toBe(2);
  });

  it("unpins a grouped tab without changing its ordinary group membership", async () => {
    const { bridge, service } = serviceWithFake();
    const ids = await findIds(service);

    const result = await service.unpinTabs({
      tabIds: [ids.tabIds.Beta!],
    });

    expect(result.status).toBe("applied");
    expect(result.affectedTabIds).toEqual([ids.tabIds.Beta]);
    const tabs = (
      await service.listTabs({
        collectionId: ids.collectionId,
        placeholder: false,
      })
    ).tabs as {
      tabId: string;
      pinned: boolean;
      group: { title: string } | null;
    }[];
    const beta = tabs.find(tab => tab.tabId === ids.tabIds.Beta);
    expect(beta).toMatchObject({
      pinned: false,
      group: { title: "Work" },
    });
    const work = bridge.snapshotValue.groups.find(
      group => group.key === "group-one",
    );
    expect(work).toMatchObject({
      pinned: false,
      tabKeys: ["tab-a", "tab-b"],
    });
    expect(bridge.mutationCalls).toBe(1);
  });

  it("rejects split views and already-unpinned tabs before unpin mutation", async () => {
    const { bridge, service } = serviceWithFake();
    const ids = await findIds(service);

    await expect(
      service.unpinTabs({ tabIds: [ids.tabIds.Gamma!] }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(
      service.unpinTabs({ tabIds: [ids.tabIds.Alpha!] }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(bridge.mutationCalls).toBe(0);
  });

  it("rejects tabs nested in ordinary groups inside Zen folders before mutation", async () => {
    const { bridge, service } = serviceWithFake(
      nestedFolderGroupSnapshotFixture(),
    );
    const ids = await findIds(service);
    const groups = (
      await service.listTabGroups({ collectionId: ids.collectionId })
    ).groups as { groupId: string; title: string; kind: string }[];
    const workGroup = groups.find(group => group.title === "Work")!;
    const nestedTabId = ids.tabIds["Nested group child"]!;

    await expectFolderMembershipError(
      service.createTabGroup({
        collectionId: ids.collectionId,
        spaceId: ids.spaceOneId,
        tabIds: [nestedTabId],
        title: "Nested tab group",
      }),
    );
    await expectFolderMembershipError(
      service.updateTabGroup({
        groupId: workGroup.groupId,
        addTabIds: [nestedTabId],
      }),
    );
    await expectFolderMembershipError(
      service.ungroupTabs({ tabIds: [nestedTabId] }),
    );
    expect(workGroup.kind).toBe("group");
    expect(bridge.mutationCalls).toBe(0);
  });

  it("rejects removing a nested group member through update_tab_group", async () => {
    const { bridge, service } = serviceWithFake(
      nestedFolderGroupSnapshotFixture(),
    );
    const ids = await findIds(service);
    const groups = (
      await service.listTabGroups({ collectionId: ids.collectionId })
    ).groups as { groupId: string; title: string; kind: string }[];
    const workGroup = groups.find(group => group.title === "Nested work")!;

    await expectFolderMembershipError(
      service.updateTabGroup({
        groupId: workGroup.groupId,
        removeTabIds: [ids.tabIds["Nested group child"]!],
      }),
    );
    expect(workGroup.kind).toBe("group");
    expect(bridge.mutationCalls).toBe(0);
  });

  it("requires the complete outer Zen folder for a nested ordinary group", async () => {
    const { bridge, service } = serviceWithFake(
      nestedFolderGroupSnapshotFixture(),
    );
    const ids = await findIds(service);

    await expect(
      service.moveTabs({
        collectionId: ids.collectionId,
        tabIds: [ids.tabIds["Nested group child"]!],
        destinationSpaceId: ids.spaceTwoId,
      }),
    ).rejects.toMatchObject({ code: "GROUP_MEMBERSHIP" });
    expect(bridge.mutationCalls).toBe(0);
  });

  it("rejects unknown IDs and cross-Space grouping with zero mutations", async () => {
    const { bridge, service } = serviceWithFake();
    const ids = await findIds(service);
    await expect(
      service.closeTabs({
        collectionId: ids.collectionId,
        tabIds: ["tab_unknown_identifier"],
      }),
    ).rejects.toMatchObject({ code: "UNKNOWN_ID" });
    await expect(
      service.createTabGroup({
        collectionId: ids.collectionId,
        spaceId: ids.spaceOneId,
        tabIds: [ids.tabIds.Alpha!, ids.tabIds.Beta!, ids.tabIds.Gamma!],
        title: "Invalid cross-Space group",
      }),
    ).rejects.toMatchObject({ code: "CROSS_SPACE" });
    expect(bridge.mutationCalls).toBe(0);
  });

  it("expands split views and includes pins in the exact preview", async () => {
    const { bridge, service } = serviceWithFake();
    const ids = await findIds(service);
    const result = await service.moveTabs({
      collectionId: ids.collectionId,
      tabIds: [ids.tabIds.Gamma!, ids.tabIds.Beta!, ids.tabIds.Alpha!],
      destinationSpaceId: ids.spaceTwoId,
    });
    expect(result.status).toBe("confirmation_required");
    const affected = result.affectedTabs as { title: string }[];
    expect(affected.map(tab => tab.title)).toEqual(
      expect.arrayContaining(["Alpha", "Beta", "Gamma", "Delta"]),
    );
    expect((result.warnings as string[]).join(" ")).toContain("pinned");
    expect((result.warnings as string[]).join(" ")).toContain("Split-view");
    expect(bridge.mutationCalls).toBe(0);
  });

  it("confirms a valid move and rejects token replay", async () => {
    const { bridge, service } = serviceWithFake();
    const ids = await findIds(service);
    const request = {
      collectionId: ids.collectionId,
      tabIds: [ids.tabIds.Alpha!, ids.tabIds.Beta!],
      destinationSpaceId: ids.spaceTwoId,
    };
    const preview = await service.moveTabs(request);
    const token = preview.confirmationToken as string;
    const result = await service.moveTabs({ ...request, confirmationToken: token });
    expect(result.status).toBe("applied");
    expect(bridge.mutationCalls).toBe(1);
    await expect(
      service.moveTabs({ ...request, confirmationToken: token }),
    ).rejects.toMatchObject({ code: "PREVIEW_REPLAY" });
  });

  it("invalidates a preview when relevant state changes", async () => {
    const { bridge, service } = serviceWithFake();
    const ids = await findIds(service);
    const request = {
      collectionId: ids.collectionId,
      tabIds: [ids.tabIds.Alpha!, ids.tabIds.Beta!],
      destinationSpaceId: ids.spaceTwoId,
    };
    const preview = await service.moveTabs(request);
    bridge.snapshotValue.tabs.find(tab => tab.key === "tab-a")!.title = "Changed";
    await expect(
      service.moveTabs({
        ...request,
        confirmationToken: preview.confirmationToken as string,
      }),
    ).rejects.toMatchObject({ code: "STALE_PREVIEW" });
    expect(bridge.mutationCalls).toBe(0);
  });

  it("returns structured partial apply details", async () => {
    const bridge = new FakeBridge();
    bridge.mutate = () =>
      Promise.resolve({
        kind: "close",
        succeeded: ["tab-c"],
        failed: [{ tabKey: "tab-c", message: "beforeunload cancelled" }],
        unattempted: [],
        verifiedSnapshot: cloneSnapshotFixture(),
      });
    const service = new ZenMcpService(bridge as unknown as BridgeClient);
    const ids = await findIds(service);
    const request = {
      collectionId: ids.collectionId,
      tabIds: [ids.tabIds.Gamma!],
    };
    const preview = await service.closeTabs(request);
    let caught: unknown;
    try {
      await service.closeTabs({
        ...request,
        confirmationToken: preview.confirmationToken as string,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ZenMcpError);
    expect(caught).toMatchObject({
      code: "PARTIAL_APPLY",
      details: {
        operation: "close",
        succeeded: ["tab-c"],
        failed: [{ tabKey: "tab-c", message: "beforeunload cancelled" }],
      },
    });
  });

  it("reports partial moves with failed and unattempted tabs", async () => {
    const bridge = new FakeBridge();
    bridge.mutate = () =>
      Promise.resolve({
        kind: "move",
        succeeded: ["tab-c"],
        failed: [{ tabKey: "tab-d", message: "move rejected" }],
        unattempted: ["tab-b"],
        verifiedSnapshot: cloneSnapshotFixture(),
      });
    const service = new ZenMcpService(bridge as unknown as BridgeClient);
    const ids = await findIds(service);
    const request = {
      collectionId: ids.collectionId,
      tabIds: [ids.tabIds.Gamma!],
      destinationSpaceId: ids.spaceOneId,
    };
    const preview = await service.moveTabs(request);
    await expect(
      service.moveTabs({
        ...request,
        confirmationToken: preview.confirmationToken as string,
      }),
    ).rejects.toMatchObject({
      code: "PARTIAL_APPLY",
      details: {
        operation: "move",
        succeeded: ["tab-c"],
        failed: [{ tabKey: "tab-d", message: "move rejected" }],
        unattempted: ["tab-b"],
      },
    });
  });

  it("fails verification when a bridge reports success without changing state", async () => {
    const bridge = new FakeBridge();
    const initialSnapshot = structuredClone(bridge.snapshotValue);
    bridge.mutate = operation =>
      Promise.resolve({
        kind: operation.kind,
        succeeded: [],
        failed: [],
        unattempted: [],
        verifiedSnapshot: structuredClone(initialSnapshot),
      });
    const service = new ZenMcpService(bridge as unknown as BridgeClient);
    const ids = await findIds(service);
    const groups = (
      await service.listTabGroups({ collectionId: ids.collectionId })
    ).groups as { groupId: string; title: string }[];
    const workGroup = groups.find(group => group.title === "Work")!;

    await expect(
      service.updateTabGroup({
        groupId: workGroup.groupId,
        title: "Renamed group",
      }),
    ).rejects.toMatchObject({
      code: "PARTIAL_APPLY",
      details: {
        operation: "update_group",
        verification: "The updated group state does not match the request.",
      },
    });
  });

  it("requires every requested tab in the bridge success report", async () => {
    const bridge = new FakeBridge();
    bridge.mutate = operation =>
      Promise.resolve({
        kind: operation.kind,
        succeeded: ["unrelated-tab"],
        failed: [],
        unattempted: [],
        verifiedSnapshot: structuredClone(bridge.snapshotValue),
      });
    const service = new ZenMcpService(bridge as unknown as BridgeClient);
    const ids = await findIds(service);
    const request = {
      collectionId: ids.collectionId,
      tabIds: [ids.tabIds.Gamma!],
    };
    const preview = await service.closeTabs(request);

    await expect(
      service.closeTabs({
        ...request,
        confirmationToken: preview.confirmationToken as string,
      }),
    ).rejects.toMatchObject({
      code: "PARTIAL_APPLY",
      details: {
        operation: "close",
        missingSuccesses: ["tab-c", "tab-d"],
      },
    });
  });

  it("creates, updates, and ungroups ordinary tab groups", async () => {
    const { service } = serviceWithFake();
    const ids = await findIds(service);
    const created = await service.createTabGroup({
      collectionId: ids.collectionId,
      spaceId: ids.spaceTwoId,
      tabIds: [ids.tabIds.Gamma!, ids.tabIds.Delta!],
      title: "Split group",
      color: "green",
    });
    const createdGroup = created.group as {
      groupId: string;
      kind: string;
      title: string;
      collapsed: boolean;
    };
    expect(createdGroup).toMatchObject({ kind: "group", collapsed: false });
    expect(createdGroup.title).toBe("Split group");

    const updated = await service.updateTabGroup({
      groupId: createdGroup.groupId,
      title: "Renamed group",
      collapsed: true,
    });
    expect(updated.group).toMatchObject({
      title: "Renamed group",
      color: "green",
      collapsed: true,
    });

    const noOp = await service.updateTabGroup({
      groupId: createdGroup.groupId,
      title: "Renamed group",
    });
    expect(noOp.status).toBe("applied");

    const ungrouped = await service.ungroupTabs({
      tabIds: [ids.tabIds.Gamma!, ids.tabIds.Delta!],
    });
    expect(ungrouped.status).toBe("applied");
    expect(ungrouped.affectedTabIds).toHaveLength(2);
  });

  it("accepts a removal-only group update with the removed tab absent from the verified group", async () => {
    const { bridge, service } = serviceWithFake();
    const ids = await findIds(service);
    const listed = await service.listTabGroups({
      collectionId: ids.collectionId,
    });
    const workGroup = (
      listed.groups as {
        groupId: string;
        title: string;
        memberTabIds: string[];
      }[]
    ).find(group => group.title === "Work")!;

    const result = await service.updateTabGroup({
      groupId: workGroup.groupId,
      removeTabIds: [ids.tabIds.Beta!],
    });

    expect(result.status).toBe("applied");
    expect(result.group).toMatchObject({
      groupId: workGroup.groupId,
      title: "Work",
      memberTabIds: [ids.tabIds.Alpha!],
    });
    const beta = (
      (
        await service.listTabs({
          collectionId: ids.collectionId,
          placeholder: true,
        })
      ).tabs as { title: string; group: unknown }[]
    ).find(tab => tab.title === "Beta");
    expect(beta?.group).toBeNull();
    expect(bridge.mutationCalls).toBe(1);
  });
});
