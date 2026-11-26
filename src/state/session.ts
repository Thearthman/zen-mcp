import { ZenMcpError } from "../errors.js";
import type {
  CollectionStatus,
  NormalizedGroup,
  NormalizedSpace,
  NormalizedTab,
  RawCollection,
  RawGroup,
  RawSnapshot,
  RawSpace,
  RawTab,
} from "../types.js";
import { shortHash, stableStringify } from "../util.js";

function sessionId(kind: string, nonce: string, rawKey: string): string {
  return `${kind}_${nonce}_${shortHash(`${kind}\0${rawKey}`)}`;
}

function composite(collectionKey: string, key: string): string {
  return `${collectionKey}\0${key}`;
}

export class SessionModel {
  readonly nonce: string;
  readonly snapshot: RawSnapshot;
  readonly collections = new Map<string, RawCollection>();
  readonly spaces = new Map<string, RawSpace>();
  readonly tabs = new Map<string, RawTab>();
  readonly groups = new Map<string, RawGroup>();
  private readonly rawCollections = new Map<string, string>();
  private readonly rawSpaces = new Map<string, string>();
  private readonly rawTabs = new Map<string, string>();
  private readonly rawGroups = new Map<string, string>();

  constructor(nonce: string, snapshot: RawSnapshot) {
    this.nonce = nonce;
    this.snapshot = snapshot;
    this.buildIndexes();
  }

  private buildIndexes(): void {
    const collectionKeys = new Set<string>();
    for (const collection of this.snapshot.collections) {
      if (collectionKeys.has(collection.key)) {
        throw new ZenMcpError(
          "BRIDGE_PROTOCOL_ERROR",
          `Duplicate collection key '${collection.key}' in bridge snapshot.`,
        );
      }
      collectionKeys.add(collection.key);
      const publicId = sessionId("collection", this.nonce, collection.key);
      this.collections.set(publicId, collection);
      this.rawCollections.set(publicId, collection.key);
    }
    const spaceKeys = new Set<string>();
    for (const space of this.snapshot.spaces) {
      const raw = composite(space.collectionKey, space.key);
      if (spaceKeys.has(raw)) {
        throw new ZenMcpError(
          "BRIDGE_PROTOCOL_ERROR",
          `Duplicate Space key '${space.key}' in bridge snapshot.`,
        );
      }
      spaceKeys.add(raw);
      const publicId = sessionId("space", this.nonce, raw);
      this.spaces.set(publicId, space);
      this.rawSpaces.set(publicId, raw);
    }
    const tabKeys = new Set<string>();
    for (const tab of this.snapshot.tabs) {
      const raw = composite(tab.collectionKey, tab.key);
      if (tabKeys.has(raw)) {
        throw new ZenMcpError(
          "BRIDGE_PROTOCOL_ERROR",
          `Duplicate tab key '${tab.key}' in bridge snapshot.`,
        );
      }
      tabKeys.add(raw);
      const publicId = sessionId("tab", this.nonce, raw);
      this.tabs.set(publicId, tab);
      this.rawTabs.set(publicId, raw);
    }
    const groupKeys = new Set<string>();
    for (const group of this.snapshot.groups) {
      const raw = composite(group.collectionKey, group.key);
      if (groupKeys.has(raw)) {
        throw new ZenMcpError(
          "BRIDGE_PROTOCOL_ERROR",
          `Duplicate tab group key '${group.key}' in bridge snapshot.`,
        );
      }
      groupKeys.add(raw);
      const publicId = sessionId("group", this.nonce, raw);
      this.groups.set(publicId, group);
      this.rawGroups.set(publicId, raw);
    }
  }

  collectionIdFor(rawKey: string): string {
    for (const [publicId, collection] of this.collections) {
      if (collection.key === rawKey) {
        return publicId;
      }
    }
    throw new ZenMcpError("UNKNOWN_ID", `Unknown collection key '${rawKey}'.`);
  }

  spaceIdFor(rawSpace: RawSpace): string {
    for (const [publicId, space] of this.spaces) {
      if (
        space.collectionKey === rawSpace.collectionKey &&
        space.key === rawSpace.key
      ) {
        return publicId;
      }
    }
    throw new ZenMcpError("UNKNOWN_ID", `Unknown Space key '${rawSpace.key}'.`);
  }

  tabIdFor(rawTab: RawTab): string {
    for (const [publicId, tab] of this.tabs) {
      if (tab.collectionKey === rawTab.collectionKey && tab.key === rawTab.key) {
        return publicId;
      }
    }
    throw new ZenMcpError("UNKNOWN_ID", `Unknown tab key '${rawTab.key}'.`);
  }

  groupIdFor(rawGroup: RawGroup): string {
    for (const [publicId, group] of this.groups) {
      if (
        group.collectionKey === rawGroup.collectionKey &&
        group.key === rawGroup.key
      ) {
        return publicId;
      }
    }
    throw new ZenMcpError("UNKNOWN_ID", `Unknown tab group key '${rawGroup.key}'.`);
  }

  requireCollection(publicId: string): RawCollection {
    const collection = this.collections.get(publicId);
    if (!collection) {
      this.unknown("collection", publicId);
    }
    return collection;
  }

  requireSpace(publicId: string): RawSpace {
    const space = this.spaces.get(publicId);
    if (!space) {
      this.unknown("Space", publicId);
    }
    return space;
  }

  requireTab(publicId: string): RawTab {
    const tab = this.tabs.get(publicId);
    if (!tab) {
      this.unknown("tab", publicId);
    }
    return tab;
  }

  requireGroup(publicId: string): RawGroup {
    const group = this.groups.get(publicId);
    if (!group) {
      this.unknown("tab group", publicId);
    }
    return group;
  }

  private unknown(kind: string, publicId: string): never {
    throw new ZenMcpError(
      "UNKNOWN_ID",
      `Unknown ${kind} identifier. Refresh discovery data and retry.`,
      { id: publicId },
    );
  }

  normalizedSpace(space: RawSpace): NormalizedSpace {
    return {
      spaceId: this.spaceIdFor(space),
      collectionId: this.collectionIdFor(space.collectionKey),
      name: space.name,
      icon: space.icon,
      order: space.order,
      active: space.active,
      containerTabId: space.containerTabId,
    };
  }

  normalizedTab(tab: RawTab): NormalizedTab {
    const rawGroup = tab.groupKey
      ? this.snapshot.groups.find(
          group =>
            group.collectionKey === tab.collectionKey && group.key === tab.groupKey,
        )
      : undefined;
    return {
      tabId: this.tabIdFor(tab),
      collectionId: this.collectionIdFor(tab.collectionKey),
      spaceId: tab.spaceKey
        ? this.spaceIdFor({
            key: tab.spaceKey,
            collectionKey: tab.collectionKey,
            name: tab.spaceName ?? "",
            icon: null,
            order: 0,
            active: false,
            containerTabId: 0,
          })
        : null,
      spaceName: tab.spaceName,
      title: tab.title,
      url: tab.url,
      pinned: tab.pinned,
      essential: tab.essential,
      discarded: tab.discarded,
      active: tab.active,
      placeholder: tab.placeholder,
      group: rawGroup
        ? {
            groupId: this.groupIdFor(rawGroup),
            kind: rawGroup.kind,
            title: rawGroup.label,
            color: rawGroup.color,
            collapsed: rawGroup.collapsed,
          }
        : null,
      mirrorCount: tab.targets.length,
      windowIds: [...new Set(tab.targets.map(target => target.windowId))].sort(
        (a, b) => a - b,
      ),
    };
  }

  normalizedGroup(group: RawGroup): NormalizedGroup {
    const space = this.snapshot.spaces.find(
      candidate =>
        candidate.collectionKey === group.collectionKey &&
        candidate.key === group.spaceKey,
    );
    if (!space) {
      throw new ZenMcpError(
        "BRIDGE_PROTOCOL_ERROR",
        `Tab group '${group.key}' references an unknown Space.`,
      );
    }
    return {
      groupId: this.groupIdFor(group),
      collectionId: this.collectionIdFor(group.collectionKey),
      spaceId: this.spaceIdFor(space),
      kind: group.kind,
      title: group.label,
      color: group.color,
      collapsed: group.collapsed,
      memberTabIds: group.tabKeys.map(tabKey => {
        const tab = this.snapshot.tabs.find(
          candidate =>
            candidate.collectionKey === group.collectionKey &&
            candidate.key === tabKey,
        );
        if (!tab) {
          throw new ZenMcpError(
            "BRIDGE_PROTOCOL_ERROR",
            `Tab group '${group.key}' references an unknown tab '${tabKey}'.`,
          );
        }
        return this.tabIdFor(tab);
      }),
    };
  }

  listCollections(): CollectionStatus[] {
    return this.snapshot.collections.map(collection => ({
      collectionId: this.collectionIdFor(collection.key),
      label: collection.label,
      synced: collection.synced,
      windowIds: collection.windowIds,
      tabCount: this.snapshot.tabs.filter(
        tab => tab.collectionKey === collection.key && !tab.placeholder,
      ).length,
      spaceCount: this.snapshot.spaces.filter(
        space => space.collectionKey === collection.key,
      ).length,
      groupCount: this.snapshot.groups.filter(
        group => group.collectionKey === collection.key && group.kind === "group",
      ).length,
      folderCount: this.snapshot.groups.filter(
        group => group.collectionKey === collection.key && group.kind === "folder",
      ).length,
    }));
  }

  fingerprintForCollectionKeys(collectionKeys: Iterable<string>): string {
    const keys = new Set(collectionKeys);
    return stableStringify({
      sessionNonce: this.nonce,
      collections: this.snapshot.collections.filter(collection =>
        keys.has(collection.key),
      ),
      spaces: this.snapshot.spaces.filter(space => keys.has(space.collectionKey)),
      tabs: this.snapshot.tabs
        .filter(tab => keys.has(tab.collectionKey))
        .map(tab => ({
          ...tab,
          targets: [...tab.targets].sort(
            (left, right) =>
              left.windowId - right.windowId || left.tabId.localeCompare(right.tabId),
          ),
        })),
      groups: this.snapshot.groups.filter(group => keys.has(group.collectionKey)),
    });
  }
}
