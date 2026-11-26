import type { z } from "zod";
import type { BridgeClient } from "./bridge/client.js";
import { ZenMcpError } from "./errors.js";
import { buildTabOutline } from "./outline.js";
import { mutationReportSchema } from "./schemas.js";
import type {
  closeTabsSchema,
  createSpaceSchema,
  createTabGroupSchema,
  listTabGroupsSchema,
  listSpacesSchema,
  listTabsSchema,
  moveTabsSchema,
  ungroupTabsSchema,
  unpinTabsSchema,
  updateTabGroupSchema,
} from "./schemas.js";
import { PreviewStore } from "./state/preview.js";
import { SessionModel } from "./state/session.js";
import type {
  CreateGroupOperation,
  CreateSpaceOperation,
  MutationOperation,
  MutationReport,
  MutationTarget,
  NormalizedTab,
  RawGroup,
  RawSnapshot,
  RawSpace,
  RawTab,
  UpdateGroupOperation,
} from "./types.js";
import { isSupportedZenVersion, versionWarning } from "./versions.js";

type ListSpacesInput = z.infer<typeof listSpacesSchema>;
type CreateSpaceInput = z.infer<typeof createSpaceSchema>;
type ListTabsInput = z.infer<typeof listTabsSchema>;
type ListGroupsInput = z.infer<typeof listTabGroupsSchema>;
type CreateGroupInput = z.infer<typeof createTabGroupSchema>;
type UpdateGroupInput = z.infer<typeof updateTabGroupSchema>;
type UngroupInput = z.infer<typeof ungroupTabsSchema>;
type UnpinInput = z.infer<typeof unpinTabsSchema>;
type MoveInput = z.infer<typeof moveTabsSchema>;
type CloseInput = z.infer<typeof closeTabsSchema>;

interface CollectionRef {
  publicId: string;
  rawKey: string;
}

interface PlannedTargets {
  collection: CollectionRef;
  tabs: RawTab[];
  targets: MutationTarget[];
}

function uniqueById<T extends { tabId: string }>(tabs: T[]): T[] {
  const seen = new Set<string>();
  return tabs.filter(tab => {
    if (seen.has(tab.tabId)) {
      return false;
    }
    seen.add(tab.tabId);
    return true;
  });
}

export class ZenMcpService {
  readonly bridge: BridgeClient;
  readonly previews = new PreviewStore();

  constructor(bridge: BridgeClient) {
    this.bridge = bridge;
  }

  async status(): Promise<Record<string, unknown>> {
    const connection = this.bridge.getStatus();
    if (!connection.connected) {
      return {
        bridgeConnected: false,
        bridgeVersion: null,
        zenVersion: null,
        profilePath: null,
        startupError: connection.startupError,
        supportedZenVersion: false,
        warning:
          connection.startupError?.message ?? "Zen bridge is not connected.",
        collections: [],
        spacesAvailable: false,
        unsupportedWindows: [],
        nextStep: "Run zen-mcp-setup --profile <profile>, restart Zen, then retry.",
      };
    }
    const model = await this.freshModel();
    return {
      bridgeConnected: true,
      bridgeVersion: model.snapshot.bridgeVersion,
      zenVersion: model.snapshot.zenVersion,
      profilePath: model.snapshot.profilePath,
      startupError: null,
      supportedZenVersion: isSupportedZenVersion(model.snapshot.zenVersion),
      warning: versionWarning(model.snapshot.zenVersion),
      collections: model.listCollections(),
      spacesAvailable:
        model.snapshot.collections.length > 0 &&
        model.snapshot.spaces.length > 0,
      unsupportedWindows: model.snapshot.unsupportedWindows,
    };
  }

  async listSpaces(input: ListSpacesInput): Promise<Record<string, unknown>> {
    const model = await this.freshModel();
    if (input.collectionId) {
      model.requireCollection(input.collectionId);
    }
    const spaces = model.snapshot.spaces
      .filter(
        space =>
          !input.collectionId ||
          model.collectionIdFor(space.collectionKey) === input.collectionId,
      )
      .map(space => model.normalizedSpace(space))
      .sort((left, right) => left.order - right.order);
    return { spaces };
  }

  async createSpace(input: CreateSpaceInput): Promise<Record<string, unknown>> {
    this.requireSupportedMutation();
    const model = await this.freshModel();
    const collection = model.requireCollection(input.collectionId);
    const collectionSpaces = model.snapshot.spaces.filter(
      space => space.collectionKey === collection.key,
    );
    if (!collectionSpaces.length) {
      throw new ZenMcpError(
        "UNSUPPORTED_API",
        "Spaces are not available for this collection.",
      );
    }
    let insertAfterSpaceKey: string | null = null;
    if (input.insertAfterSpaceId) {
      const anchor = model.requireSpace(input.insertAfterSpaceId);
      if (anchor.collectionKey !== collection.key) {
        throw new ZenMcpError(
          "CROSS_COLLECTION",
          "The insertion anchor belongs to a different collection.",
        );
      }
      insertAfterSpaceKey = anchor.key;
    }
    const operation: CreateSpaceOperation = {
      collectionKey: collection.key,
      name: input.name,
      icon: input.icon ?? null,
      insertAfterSpaceKey,
      expectedSpaceKeys: collectionSpaces.map(space => space.key),
    };
    const report = await this.execute({ kind: "create_space", operation }, model);
    const verified = new SessionModel(model.nonce, report.verifiedSnapshot);
    const created = report.createdResource
      ? verified.snapshot.spaces.find(
          space =>
            space.collectionKey === collection.key &&
            space.key === report.createdResource?.key,
        )
      : undefined;
    return {
      status: "applied",
      createdSpace: created ? verified.normalizedSpace(created) : null,
      verified: this.verificationSummary(verified),
    };
  }

  async listTabs(input: ListTabsInput): Promise<Record<string, unknown>> {
    const model = await this.freshModel();
    if (input.collectionId) {
      model.requireCollection(input.collectionId);
    }
    if (input.spaceId) {
      model.requireSpace(input.spaceId);
    }
    const url = input.url?.toLocaleLowerCase();
    const title = input.title?.toLocaleLowerCase();
    const tabs = model.snapshot.tabs
      .map(tab => model.normalizedTab(tab))
      .filter(tab => {
        if (!input.placeholder && tab.placeholder) {
          return false;
        }
        return (
          (!input.collectionId || tab.collectionId === input.collectionId) &&
          (!input.spaceId || tab.spaceId === input.spaceId) &&
          (!url || tab.url.toLocaleLowerCase().includes(url)) &&
          (!title || tab.title.toLocaleLowerCase().includes(title)) &&
          (input.pinned === undefined || tab.pinned === input.pinned) &&
          (input.grouped === undefined || (tab.group !== null) === input.grouped) &&
          (input.discarded === undefined || tab.discarded === input.discarded) &&
          (input.essential === undefined || tab.essential === input.essential)
        );
      });
    const uniqueTabs = uniqueById(tabs);
    return {
      tabs: uniqueTabs,
      outline: buildTabOutline(model, uniqueTabs),
    };
  }

  async listTabGroups(input: ListGroupsInput): Promise<Record<string, unknown>> {
    const model = await this.freshModel();
    if (input.collectionId) {
      model.requireCollection(input.collectionId);
    }
    if (input.spaceId) {
      model.requireSpace(input.spaceId);
    }
    const groups = model.snapshot.groups
      .map(group => model.normalizedGroup(group))
      .filter(
        group =>
          (!input.collectionId || group.collectionId === input.collectionId) &&
          (!input.spaceId || group.spaceId === input.spaceId),
      );
    return {
      groups,
      groupCount: groups.filter(group => group.kind === "group").length,
      folderCount: groups.filter(group => group.kind === "folder").length,
    };
  }

  async createTabGroup(input: CreateGroupInput): Promise<Record<string, unknown>> {
    this.requireSupportedMutation();
    const model = await this.freshModel();
    const collection = model.requireCollection(input.collectionId);
    const space = model.requireSpace(input.spaceId);
    this.requireSpaceInCollection(space, collection.key);
    const planned = this.resolveAndExpand(model, collection, input.tabIds);
    this.requireSameSpace(planned.tabs, space.key);
    this.requireNoFolderMembers(model, planned.tabs, "create_tab_group");
    this.requireNoEssentials(planned.tabs);
    this.requireNoPinnedGroupMembers(model, planned.tabs);
    this.requireWholeExistingGroups(model, planned.tabs);
    const existingGroup = planned.tabs
      .map(tab => this.groupForTab(model, tab))
      .find((group): group is RawGroup => group !== undefined);
    if (existingGroup) {
      throw new ZenMcpError(
        "GROUP_MEMBERSHIP",
        "Selected tabs are already in an ordinary tab group. Use update_tab_group or ungroup_tabs instead.",
        { groupId: model.groupIdFor(existingGroup), groupKey: existingGroup.key },
      );
    }
    this.requireCommonWindow(planned.tabs);
    const operation: CreateGroupOperation = {
      collectionKey: collection.key,
      spaceKey: space.key,
      targets: planned.targets,
      label: input.title,
      color: input.color ?? null,
    };
    const report = await this.execute({ kind: "create_group", operation }, model);
    const verified = new SessionModel(model.nonce, report.verifiedSnapshot);
    const rawGroup = report.createdResource
      ? verified.snapshot.groups.find(
          group =>
            group.collectionKey === collection.key &&
            group.key === report.createdResource?.key,
        )
      : undefined;
    return {
      status: "applied",
      group: rawGroup ? verified.normalizedGroup(rawGroup) : null,
      verified: this.verificationSummary(verified),
    };
  }

  async updateTabGroup(input: UpdateGroupInput): Promise<Record<string, unknown>> {
    this.requireSupportedMutation();
    const model = await this.freshModel();
    const group = model.requireGroup(input.groupId);
    this.requireOrdinaryTabGroup(group, "update_tab_group");
    const collection = model.requireCollection(
      model.collectionIdFor(group.collectionKey),
    );
    const space = model.requireSpace(model.spaceIdFor({
      key: group.spaceKey,
      collectionKey: group.collectionKey,
      name: "",
      icon: null,
      order: 0,
      active: false,
      containerTabId: 0,
    }));
    const addTabs = input.addTabIds?.length
      ? this.resolveAndExpand(model, collection, input.addTabIds).tabs.filter(
          tab => tab.groupKey !== group.key,
        )
      : [];
    if (addTabs.length) {
      this.requireSameSpace(addTabs, space.key);
      this.requireNoEssentials(addTabs);
      this.requireNoFolderMembers(model, addTabs, "update_tab_group");
      this.requireNoPinnedGroupMembers(model, addTabs);
      this.requireWholeExistingGroups(model, addTabs);
      if (addTabs.some(tab => !tab.targets.some(target => target.windowId === group.windowId))) {
        throw new ZenMcpError(
          "CROSS_SPACE",
          "Added tabs must be available in the browser window that owns the group.",
        );
      }
    }
    const removeTabs = input.removeTabIds?.length
      ? this.resolveAndExpand(model, collection, input.removeTabIds).tabs
      : [];
    if (removeTabs.length) {
      this.requireNoFolderMembers(model, removeTabs, "update_tab_group");
    }
    for (const tab of removeTabs) {
      if (tab.groupKey !== group.key) {
        throw new ZenMcpError(
          "GROUP_MEMBERSHIP",
          "Only current members of the requested group can be removed.",
          { tabId: model.tabIdFor(tab), groupId: input.groupId },
        );
      }
    }
    const operation: UpdateGroupOperation = {
      collectionKey: group.collectionKey,
      groupKey: group.key,
      expectedGroup: {
        spaceKey: group.spaceKey,
        label: group.label,
        color: group.color,
        collapsed: group.collapsed,
        tabKeys: group.tabKeys,
      },
      ...(input.title === undefined ? {} : { label: input.title }),
      ...(input.color === undefined ? {} : { color: input.color }),
      ...(input.collapsed === undefined ? {} : { collapsed: input.collapsed }),
      ...(addTabs.length === 0
        ? {}
        : { addTargets: this.toMutationTargets(model, addTabs) }),
      ...(removeTabs.length === 0
        ? {}
        : { removeTargets: this.toMutationTargets(model, removeTabs) }),
    };
    const report = await this.execute({ kind: "update_group", operation }, model);
    const verified = new SessionModel(model.nonce, report.verifiedSnapshot);
    const updated = verified.snapshot.groups.find(
      candidate =>
        candidate.collectionKey === group.collectionKey && candidate.key === group.key,
    );
    return {
      status: "applied",
      group: updated ? verified.normalizedGroup(updated) : null,
      verified: this.verificationSummary(verified),
    };
  }

  async ungroupTabs(input: UngroupInput): Promise<Record<string, unknown>> {
    this.requireSupportedMutation();
    const model = await this.freshModel();
    const first = model.requireTab(input.tabIds[0] ?? "");
    const collection = model.requireCollection(
      model.collectionIdFor(first.collectionKey),
    );
    const planned = this.resolveAndExpand(model, collection, input.tabIds);
    this.requireNoFolderMembers(model, planned.tabs, "ungroup_tabs");
    this.requireNoEssentials(planned.tabs);
    for (const tab of planned.tabs) {
      if (!tab.groupKey) {
        throw new ZenMcpError(
          "GROUP_MEMBERSHIP",
          "Every requested tab must currently belong to an ordinary tab group.",
          { tabId: model.tabIdFor(tab) },
        );
      }
    }
    const report = await this.execute(
      {
        kind: "ungroup",
        operation: {
          collectionKey: collection.key,
          targets: planned.targets,
        },
      },
      model,
    );
    const verified = new SessionModel(model.nonce, report.verifiedSnapshot);
    return {
      status: "applied",
      verified: this.verificationSummary(verified),
      affectedTabIds: planned.tabs.map(tab => verified.tabIdFor(
        verified.snapshot.tabs.find(
          candidate =>
            candidate.collectionKey === tab.collectionKey &&
            candidate.key === tab.key,
        ) ?? tab,
      )),
    };
  }

  async unpinTabs(input: UnpinInput): Promise<Record<string, unknown>> {
    this.requireSupportedMutation();
    const model = await this.freshModel();
    const first = model.requireTab(input.tabIds[0] ?? "");
    const collection = model.requireCollection(
      model.collectionIdFor(first.collectionKey),
    );
    const planned = this.resolveAndExpand(model, collection, input.tabIds);
    this.requireNoFolderMembers(model, planned.tabs, "unpin_tabs");
    this.requireNoEssentials(planned.tabs);
    for (const tab of planned.tabs) {
      if (tab.splitViewKey !== null) {
        throw new ZenMcpError(
          "INVALID_REQUEST",
          "Split views cannot be unpinned as individual tabs.",
          { tabId: model.tabIdFor(tab) },
        );
      }
      if (!tab.pinned) {
        throw new ZenMcpError(
          "INVALID_REQUEST",
          "Every requested tab must currently be pinned.",
          { tabId: model.tabIdFor(tab) },
        );
      }
    }
    const report = await this.execute(
      {
        kind: "unpin",
        operation: {
          collectionKey: collection.key,
          targets: planned.targets,
        },
      },
      model,
    );
    const verified = new SessionModel(model.nonce, report.verifiedSnapshot);
    return {
      status: "applied",
      verified: this.verificationSummary(verified),
      affectedTabIds: planned.tabs.map(tab =>
        verified.tabIdFor(
          verified.snapshot.tabs.find(
            candidate =>
              candidate.collectionKey === tab.collectionKey &&
              candidate.key === tab.key,
          ) ?? tab,
        ),
      ),
    };
  }

  async moveTabs(input: MoveInput): Promise<Record<string, unknown>> {
    this.requireSupportedMutation();
    const args = {
      collectionId: input.collectionId,
      tabIds: input.tabIds,
      destinationSpaceId: input.destinationSpaceId,
    };
    const record = input.confirmationToken
      ? this.previews.consume<unknown>(
          input.confirmationToken,
          "move_tabs",
          args,
        )
      : null;
    const model = await this.freshModel();
    const collection = model.requireCollection(input.collectionId);
    if (record) {
      this.previews.assertCurrentFingerprint(
        record,
        model.fingerprintForCollectionKeys([collection.key]),
      );
    }
    const destination = model.requireSpace(input.destinationSpaceId);
    this.requireSpaceInCollection(destination, collection.key);
    const planned = this.resolveAndExpand(model, collection, input.tabIds);
    this.requireNoEssentials(planned.tabs);
    this.requireWholeExistingGroups(model, planned.tabs);
    if (planned.tabs.every(tab => tab.spaceKey === destination.key)) {
      throw new ZenMcpError(
        "INVALID_REQUEST",
        "All requested tabs are already in the destination Space.",
      );
    }
    if (planned.tabs.every(tab => tab.spaceKey !== destination.key)) {
      // Intentionally no restriction on a mixed set; the preview is the source of truth.
    }
    if (!record) {
      return this.previewMove(model, planned, destination, args);
    }
    const report = await this.execute(
      {
        kind: "move",
        operation: {
          collectionKey: collection.key,
          destinationSpaceKey: destination.key,
          targets: planned.targets,
        },
      },
      model,
    );
    return this.confirmedMutationResult(report, model, collection.key, planned.tabs);
  }

  async closeTabs(input: CloseInput): Promise<Record<string, unknown>> {
    this.requireSupportedMutation();
    const args = {
      collectionId: input.collectionId,
      tabIds: input.tabIds,
    };
    const record = input.confirmationToken
      ? this.previews.consume<unknown>(
          input.confirmationToken,
          "close_tabs",
          args,
        )
      : null;
    const model = await this.freshModel();
    const collection = model.requireCollection(input.collectionId);
    if (record) {
      this.previews.assertCurrentFingerprint(
        record,
        model.fingerprintForCollectionKeys([collection.key]),
      );
    }
    const planned = this.resolveAndExpand(model, collection, input.tabIds);
    this.requireNoEssentials(planned.tabs);
    if (!record) {
      return this.previewClose(model, planned, args);
    }
    const report = await this.execute(
      {
        kind: "close",
        operation: {
          collectionKey: collection.key,
          targets: planned.targets,
        },
      },
      model,
    );
    return this.confirmedMutationResult(report, model, collection.key, planned.tabs);
  }

  private async freshModel(): Promise<SessionModel> {
    const snapshot = await this.bridge.snapshot();
    const session = this.bridge.currentSession;
    if (!session) {
      throw new ZenMcpError("BRIDGE_UNAVAILABLE", "Zen bridge disconnected.");
    }
    return new SessionModel(session.nonce, snapshot);
  }

  private requireSupportedMutation(): void {
    const status = this.bridge.getStatus();
    if (!status.connected) {
      throw new ZenMcpError("BRIDGE_UNAVAILABLE", "Zen bridge is not connected.");
    }
    if (!isSupportedZenVersion(status.zenVersion)) {
      throw new ZenMcpError(
        "UNSUPPORTED_ZEN_VERSION",
        status.warning ?? "Unsupported Zen version.",
      );
    }
  }

  private requireSpaceInCollection(space: RawSpace, collectionKey: string): void {
    if (space.collectionKey !== collectionKey) {
      throw new ZenMcpError(
        "CROSS_COLLECTION",
        "The Space does not belong to the requested collection.",
      );
    }
  }

  private resolveAndExpand(
    model: SessionModel,
    collection: { key: string },
    ids: string[],
  ): PlannedTargets {
    const selected = new Map<string, RawTab>();
    for (const id of ids) {
      const tab = model.requireTab(id);
      if (tab.collectionKey !== collection.key) {
        throw new ZenMcpError(
          "CROSS_COLLECTION",
          "All requested tabs must belong to the same collection.",
          { tabId: id },
        );
      }
      selected.set(tab.key, tab);
    }
    for (const tab of [...selected.values()]) {
      for (const splitKey of tab.splitViewTabKeys) {
        const splitTab = model.snapshot.tabs.find(
          candidate =>
            candidate.collectionKey === collection.key && candidate.key === splitKey,
        );
        if (!splitTab) {
          throw new ZenMcpError(
            "UNKNOWN_ID",
            "A split-view member could not be resolved. Refresh discovery data.",
            { tabId: model.tabIdFor(tab) },
          );
        }
        selected.set(splitTab.key, splitTab);
      }
    }
    const tabs = [...selected.values()];
    for (const tab of tabs) {
      if (tab.placeholder) {
        throw new ZenMcpError(
          "PROTECTED_TAB",
          "Placeholder tabs cannot be selected for mutation.",
          { tabId: model.tabIdFor(tab) },
        );
      }
    }
    return {
      collection: {
        publicId: model.collectionIdFor(collection.key),
        rawKey: collection.key,
      },
      tabs,
      targets: this.toMutationTargets(model, tabs),
    };
  }

  private toMutationTargets(
    model: SessionModel,
    tabs: RawTab[],
  ): MutationTarget[] {
    return tabs.map(tab => ({
      collectionKey: tab.collectionKey,
      tabKey: tab.key,
      targets: tab.targets,
      expected: {
        spaceKey: tab.spaceKey,
        groupKey: tab.groupKey,
        folderKeys: this.foldersContainingTab(model, tab)
          .map(group => group.key)
          .sort(),
        splitViewKey: tab.splitViewKey,
        title: tab.title,
        url: tab.url,
        pinned: tab.pinned,
        essential: tab.essential,
      },
    }));
  }

  private requireNoEssentials(tabs: RawTab[]): void {
    const essential = tabs.find(tab => tab.essential);
    if (essential) {
      throw new ZenMcpError(
        "PROTECTED_TAB",
        "Essential tabs cannot be moved, grouped, ungrouped, or closed.",
        { tabKey: essential.key, targets: essential.targets },
      );
    }
  }

  private groupForTab(model: SessionModel, tab: RawTab): RawGroup | undefined {
    if (!tab.groupKey) {
      return undefined;
    }
    return model.snapshot.groups.find(
      group =>
        group.collectionKey === tab.collectionKey &&
        group.key === tab.groupKey,
    );
  }

  private foldersContainingTab(model: SessionModel, tab: RawTab): RawGroup[] {
    return model.snapshot.groups.filter(
      group =>
        group.collectionKey === tab.collectionKey &&
        group.kind === "folder" &&
        group.tabKeys.includes(tab.key),
    );
  }

  private requireNoFolderMembers(
    model: SessionModel,
    tabs: RawTab[],
    operation:
      | "create_tab_group"
      | "update_tab_group"
      | "ungroup_tabs"
      | "unpin_tabs",
  ): void {
    const membership = tabs
      .map(tab => ({
        tab,
        folder: this.foldersContainingTab(model, tab)[0],
      }))
      .find(candidate => candidate.folder !== undefined);
    if (!membership?.folder) {
      return;
    }
    const message = (() => {
      switch (operation) {
        case "create_tab_group":
          return "Zen folders are not ordinary tab groups. Select tabs outside Zen folders before creating a tab group.";
        case "update_tab_group":
          return "Zen folders are not ordinary tab groups. Select tabs outside Zen folders before adding tabs to a tab group.";
        case "ungroup_tabs":
          return "Zen folders are not ordinary tab groups and cannot be ungrouped with ungroup_tabs.";
        case "unpin_tabs":
          return "Zen folders are not ordinary tab groups and tabs inside them cannot be unpinned with unpin_tabs.";
      }
    })();
    throw new ZenMcpError("GROUP_MEMBERSHIP", message, {
      tabId: model.tabIdFor(membership.tab),
      groupId: model.groupIdFor(membership.folder),
    });
  }

  private requireNoPinnedGroupMembers(
    model: SessionModel,
    tabs: RawTab[],
  ): void {
    const pinned = tabs.find(tab => tab.pinned);
    if (!pinned) {
      return;
    }
    throw new ZenMcpError(
      "GROUP_MEMBERSHIP",
      "Pinned tabs cannot be members of ordinary tab groups because Zen hides those groups when pinned tabs are collapsed. Unpin or exclude pinned tabs.",
      { tabId: model.tabIdFor(pinned) },
    );
  }

  private requireOrdinaryTabGroup(
    group: RawGroup,
    operation: "update_tab_group",
  ): void {
    if (group.kind === "group") {
      return;
    }
    throw new ZenMcpError(
      "GROUP_MEMBERSHIP",
      `Zen folders are not ordinary tab groups and cannot be changed with ${operation}.`,
      { groupId: group.key, kind: group.kind },
    );
  }

  private requireSameSpace(tabs: RawTab[], spaceKey: string): void {
    const other = tabs.find(tab => tab.spaceKey !== spaceKey);
    if (other) {
      throw new ZenMcpError(
        "CROSS_SPACE",
        "All requested tabs must belong to the same Space.",
        { tabKey: other.key, actualSpaceKey: other.spaceKey, expectedSpaceKey: spaceKey },
      );
    }
  }

  private requireWholeExistingGroups(
    model: SessionModel,
    tabs: RawTab[],
  ): void {
    const selected = new Set(
      tabs.map(tab => `${tab.collectionKey}\0${tab.key}`),
    );
    const checked = new Set<string>();
    for (const tab of tabs) {
      const relatedGroups = [
        this.groupForTab(model, tab),
        ...this.foldersContainingTab(model, tab),
      ].filter((group): group is RawGroup => group !== undefined);
      for (const group of relatedGroups) {
        const groupKey = `${group.collectionKey}\0${group.key}`;
        if (checked.has(groupKey)) {
          continue;
        }
        checked.add(groupKey);
        if (
          group.tabKeys.some(
            key => !selected.has(`${group.collectionKey}\0${key}`),
          )
        ) {
          throw new ZenMcpError(
            "GROUP_MEMBERSHIP",
            "Select the complete group or Zen folder before moving or regrouping its tabs.",
            { tabKey: tab.key, groupKey: group.key, kind: group.kind },
          );
        }
      }
    }
  }

  private requireCommonWindow(tabs: RawTab[]): void {
    const candidates = new Set(tabs[0]?.targets.map(target => target.windowId) ?? []);
    for (const tab of tabs.slice(1)) {
      const available = new Set(tab.targets.map(target => target.windowId));
      for (const windowId of candidates) {
        if (!available.has(windowId)) {
          candidates.delete(windowId);
        }
      }
    }
    if (candidates.size === 0) {
      throw new ZenMcpError(
        "CROSS_SPACE",
        "Selected tabs do not share a browser window that can own an ordinary tab group.",
      );
    }
  }

  private previewMove(
    model: SessionModel,
    planned: PlannedTargets,
    destination: RawSpace,
    args: { collectionId: string; tabIds: string[]; destinationSpaceId: string },
  ): Record<string, unknown> {
    const warnings = this.previewWarnings(model, planned.tabs);
    warnings.push(
      `Tabs will be moved to Space '${destination.name}', not activated.`,
    );
    const preview = this.previews.issue({
      operation: "move_tabs",
      args,
      fingerprint: model.fingerprintForCollectionKeys([planned.collection.rawKey]),
      payload: { kind: "move", tabKeys: planned.tabs.map(tab => tab.key) },
    });
    return {
      status: "confirmation_required",
      operation: "move_tabs",
      affectedTabs: this.normalizedAffectedTabs(model, planned.tabs),
      warnings,
      ...preview,
    };
  }

  private previewClose(
    model: SessionModel,
    planned: PlannedTargets,
    args: { collectionId: string; tabIds: string[] },
  ): Record<string, unknown> {
    const warnings = this.previewWarnings(model, planned.tabs);
    warnings.push("Closing tabs cannot be undone by zen-mcp.");
    const preview = this.previews.issue({
      operation: "close_tabs",
      args,
      fingerprint: model.fingerprintForCollectionKeys([planned.collection.rawKey]),
      payload: { kind: "close", tabKeys: planned.tabs.map(tab => tab.key) },
    });
    return {
      status: "confirmation_required",
      operation: "close_tabs",
      affectedTabs: this.normalizedAffectedTabs(model, planned.tabs),
      warnings,
      ...preview,
    };
  }

  private normalizedAffectedTabs(
    model: SessionModel,
    tabs: RawTab[],
  ): NormalizedTab[] {
    return uniqueById(tabs.map(tab => model.normalizedTab(tab)));
  }

  private previewWarnings(model: SessionModel, tabs: RawTab[]): string[] {
    const warnings: string[] = [];
    if (tabs.some(tab => tab.pinned)) {
      warnings.push("The affected set includes explicitly selected pinned tabs.");
    }
    if (tabs.some(tab => tab.splitViewTabKeys.length > 0)) {
      warnings.push("Split-view units were expanded to include every member.");
    }
    if (tabs.some(tab => tab.targets.length > 1)) {
      warnings.push("Mirrored tabs are represented once; all mirror window IDs are listed.");
    }
    const groups = new Map<string, RawGroup>();
    for (const tab of tabs) {
      const group = this.groupForTab(model, tab);
      if (group) {
        groups.set(`${group.collectionKey}\0${group.key}`, group);
      }
      for (const folder of this.foldersContainingTab(model, tab)) {
        groups.set(`${folder.collectionKey}\0${folder.key}`, folder);
      }
    }
    const groupCount = [...groups.values()].filter(
      group => group.kind === "group",
    ).length;
    const folderCount = [...groups.values()].filter(
      group => group.kind === "folder",
    ).length;
    if (groupCount > 0 || folderCount > 0) {
      const counts = [
        groupCount > 0
          ? `${groupCount} ordinary tab group${groupCount === 1 ? "" : "s"}`
          : null,
        folderCount > 0
          ? `${folderCount} Zen folder${folderCount === 1 ? "" : "s"}`
          : null,
      ].filter((count): count is string => count !== null);
      warnings.push(`The affected set includes ${counts.join(" and ")}.`);
    }
    return warnings;
  }

  private async execute(
    operation: MutationOperation,
    prior: SessionModel,
  ): Promise<MutationReport> {
    const report = mutationReportSchema.parse(await this.bridge.mutate(operation));
    this.assertComplete(report, operation, prior);
    return report;
  }

  private assertComplete(
    report: MutationReport,
    operation: MutationOperation,
    prior: SessionModel,
  ): void {
    if (report.kind !== operation.kind) {
      throw new ZenMcpError(
        "BRIDGE_PROTOCOL_ERROR",
        "The bridge returned a report for a different operation.",
        { expected: operation.kind, actual: report.kind },
      );
    }
    const expectedTargets = this.mutationTargets(operation);
    const succeeded = new Set(report.succeeded);
    const missingSuccesses = expectedTargets
      .map(target => target.tabKey)
      .filter(tabKey => !succeeded.has(tabKey));
    if (
      report.failed.length ||
      report.unattempted.length ||
      missingSuccesses.length
    ) {
      this.throwMutationVerificationFailure(
        "The browser mutation completed only partially. No rollback was attempted.",
        report,
        { missingSuccesses },
      );
    }

    const verificationError =
      this.finalStateError(
        operation,
        report.verifiedSnapshot,
        report.createdResource,
      ) ?? this.mutationScopeError(prior.snapshot, operation, report);
    if (verificationError) {
      this.throwMutationVerificationFailure(
        "The bridge reported success, but the verified browser state does not match the requested mutation.",
        report,
        { verification: verificationError },
      );
    }
  }

  private mutationScopeError(
    prior: RawSnapshot,
    operation: MutationOperation,
    report: MutationReport,
  ): string | null {
    const targetKeys = new Set<string>();
    const affectedGroups = new Set<string>();
    const addGroup = (group: RawGroup): void => {
      affectedGroups.add(`${group.collectionKey}\0${group.key}`);
    };
    const addTarget = (target: MutationTarget): void => {
      targetKeys.add(`${target.collectionKey}\0${target.tabKey}`);
      if (target.expected.groupKey) {
        affectedGroups.add(
          `${target.collectionKey}\0${target.expected.groupKey}`,
        );
      }
      for (const folderKey of target.expected.folderKeys) {
        affectedGroups.add(`${target.collectionKey}\0${folderKey}`);
      }
    };

    switch (operation.kind) {
      case "create_space":
        break;
      case "create_group":
      case "ungroup":
      case "unpin":
      case "move":
      case "close":
        operation.operation.targets.forEach(addTarget);
        break;
      case "update_group":
        affectedGroups.add(
          `${operation.operation.collectionKey}\0${operation.operation.groupKey}`,
        );
        operation.operation.addTargets?.forEach(addTarget);
        operation.operation.removeTargets?.forEach(addTarget);
        break;
    }

    for (const group of prior.groups) {
      if (
        group.tabKeys.some(tabKey =>
          targetKeys.has(`${group.collectionKey}\0${tabKey}`),
        )
      ) {
        addGroup(group);
      }
    }

    const priorGroups = new Map(
      prior.groups.map(group => [`${group.collectionKey}\0${group.key}`, group]),
    );
    const verifiedGroups = new Map(
      report.verifiedSnapshot.groups.map(group => [
        `${group.collectionKey}\0${group.key}`,
        group,
      ]),
    );
    const createdGroupKey =
      report.createdResource?.kind === "group"
        ? `${operation.operation.collectionKey}\0${report.createdResource.key}`
        : null;

    for (const group of report.verifiedSnapshot.groups) {
      const key = `${group.collectionKey}\0${group.key}`;
      if (!priorGroups.has(key) && key !== createdGroupKey) {
        return `Mutation created an unexpected tab group '${group.label || group.key}'.`;
      }
    }

    for (const [key, before] of priorGroups) {
      if (affectedGroups.has(key)) {
        continue;
      }
      const after = verifiedGroups.get(key);
      if (!after) {
        return `Mutation removed unrelated ${before.kind === "folder" ? "Zen folder" : "tab group"} '${before.label || before.key}'.`;
      }
      if (this.groupScopeFingerprint(before) !== this.groupScopeFingerprint(after)) {
        return `Mutation changed unrelated ${before.kind === "folder" ? "Zen folder" : "tab group"} '${before.label || before.key}'.`;
      }
    }
    return null;
  }

  private groupScopeFingerprint(group: RawGroup): string {
    return JSON.stringify({
      collectionKey: group.collectionKey,
      spaceKey: group.spaceKey,
      kind: group.kind,
      label: group.label,
      color: group.color,
      collapsed: group.collapsed,
      tabKeys: [...group.tabKeys].sort(),
    });
  }

  private mutationTargets(operation: MutationOperation): MutationTarget[] {
    switch (operation.kind) {
      case "create_space":
        return [];
      case "create_group":
      case "ungroup":
      case "unpin":
      case "move":
      case "close":
        return operation.operation.targets;
      case "update_group":
        return [
          ...(operation.operation.addTargets ?? []),
          ...(operation.operation.removeTargets ?? []),
        ];
    }
  }

  private throwMutationVerificationFailure(
    message: string,
    report: MutationReport,
    verification: Record<string, unknown>,
  ): never {
    throw new ZenMcpError("PARTIAL_APPLY", message, {
      operation: report.kind,
      succeeded: report.succeeded,
      failed: report.failed,
      unattempted: report.unattempted,
      ...verification,
      verified: {
        collections: report.verifiedSnapshot.collections.length,
        spaces: report.verifiedSnapshot.spaces.length,
        tabs: report.verifiedSnapshot.tabs.length,
        groupCount: report.verifiedSnapshot.groups.filter(
          group => group.kind === "group",
        ).length,
        folderCount: report.verifiedSnapshot.groups.filter(
          group => group.kind === "folder",
        ).length,
      },
    });
  }

  private finalStateError(
    operation: MutationOperation,
    snapshot: MutationReport["verifiedSnapshot"],
    createdResource: MutationReport["createdResource"],
  ): string | null {
    const tabFor = (collectionKey: string, tabKey: string) =>
      snapshot.tabs.find(
        tab => tab.collectionKey === collectionKey && tab.key === tabKey,
      );
    const groupFor = (collectionKey: string, groupKey: string) =>
      snapshot.groups.find(
        group => group.collectionKey === collectionKey && group.key === groupKey,
      );

    switch (operation.kind) {
      case "create_space": {
        if (createdResource?.kind !== "space") {
          return "The report did not identify the created Space.";
        }
        const created = snapshot.spaces.find(
          space =>
            space.collectionKey === operation.operation.collectionKey &&
            space.key === createdResource.key,
        );
        if (!created) {
          return "The created Space is absent from the verified snapshot.";
        }
        if (
          created.name !== operation.operation.name ||
          created.icon !== operation.operation.icon
        ) {
          return "The created Space metadata does not match the request.";
        }
        const missingPriorSpace = operation.operation.expectedSpaceKeys.find(
          key =>
            !snapshot.spaces.some(
              space =>
                space.collectionKey === operation.operation.collectionKey &&
                space.key === key,
            ),
        );
        return missingPriorSpace
          ? `Existing Space '${missingPriorSpace}' disappeared during creation.`
          : null;
      }
      case "create_group": {
        if (createdResource?.kind !== "group") {
          return "The report did not identify the created group.";
        }
        const group = groupFor(
          operation.operation.collectionKey,
          createdResource.key,
        );
        if (!group) {
          return "The created group is absent from the verified snapshot.";
        }
        if (
          group.kind !== "group" ||
          group.spaceKey !== operation.operation.spaceKey ||
          group.label !== operation.operation.label ||
          group.collapsed ||
          (operation.operation.color !== null &&
            group.color !== operation.operation.color)
        ) {
          return "The created group metadata does not match the request.";
        }
        const expectedTabKeys = operation.operation.targets
          .map(target => target.tabKey)
          .sort();
        if (
          JSON.stringify([...group.tabKeys].sort()) !==
          JSON.stringify(expectedTabKeys)
        ) {
          return "The created group membership does not match the selection.";
        }
        const mismatchedTab = operation.operation.targets.find(target => {
          const tab = tabFor(operation.operation.collectionKey, target.tabKey);
          return !tab || tab.groupKey !== group.key;
        });
        return mismatchedTab
          ? `Tab '${mismatchedTab.tabKey}' is not in the created group.`
          : null;
      }
      case "update_group": {
        const expected = operation.operation.expectedGroup;
        const group = groupFor(
          operation.operation.collectionKey,
          operation.operation.groupKey,
        );
        if (!group) {
          return "The updated group is absent from the verified snapshot.";
        }
        const expectedTabKeys = new Set(expected.tabKeys);
        for (const target of operation.operation.removeTargets ?? []) {
          expectedTabKeys.delete(target.tabKey);
        }
        for (const target of operation.operation.addTargets ?? []) {
          expectedTabKeys.add(target.tabKey);
        }
        if (
          group.kind !== "group" ||
          group.spaceKey !== expected.spaceKey ||
          group.label !== (operation.operation.label ?? expected.label) ||
          group.color !==
            (operation.operation.color === undefined
              ? expected.color
              : operation.operation.color) ||
          group.collapsed !==
            (operation.operation.collapsed ?? expected.collapsed) ||
          JSON.stringify([...group.tabKeys].sort()) !==
            JSON.stringify([...expectedTabKeys].sort())
        ) {
          return "The updated group state does not match the request.";
        }
        for (const target of operation.operation.addTargets ?? []) {
          if (
            tabFor(operation.operation.collectionKey, target.tabKey)?.groupKey !==
            group.key
          ) {
            return `Added tab '${target.tabKey}' is not in the updated group.`;
          }
        }
        for (const target of operation.operation.removeTargets ?? []) {
          if (
            tabFor(operation.operation.collectionKey, target.tabKey)?.groupKey ===
            group.key
          ) {
            return `Removed tab '${target.tabKey}' remains in the updated group.`;
          }
        }
        return null;
      }
      case "ungroup": {
        const grouped = operation.operation.targets.find(
          target =>
            tabFor(operation.operation.collectionKey, target.tabKey)
              ?.groupKey !== null,
        );
        return grouped
          ? `Tab '${grouped.tabKey}' remains grouped after ungroup_tabs.`
          : null;
      }
      case "unpin": {
        const failed = operation.operation.targets.find(target => {
          const tab = tabFor(operation.operation.collectionKey, target.tabKey);
          if (
            !tab ||
            tab.pinned ||
            tab.url !== target.expected.url ||
            tab.spaceKey !== target.expected.spaceKey ||
            tab.groupKey !== target.expected.groupKey ||
            tab.splitViewKey !== target.expected.splitViewKey
          ) {
            return true;
          }
          const nestedInFolder = snapshot.groups.some(
            group =>
              group.collectionKey === operation.operation.collectionKey &&
              group.kind === "folder" &&
              group.tabKeys.includes(target.tabKey),
          );
          const groupStillPinned =
            target.expected.groupKey !== null &&
            groupFor(
              operation.operation.collectionKey,
              target.expected.groupKey,
            )?.pinned === true;
          return nestedInFolder || groupStillPinned;
        });
        return failed
          ? `Tab '${failed.tabKey}' did not become unpinned while retaining its previous context.`
          : null;
      }
      case "move": {
        const failed = operation.operation.targets.find(target => {
          const tab = tabFor(operation.operation.collectionKey, target.tabKey);
          return (
            !tab ||
            tab.spaceKey !== operation.operation.destinationSpaceKey ||
            tab.groupKey !== target.expected.groupKey ||
            tab.splitViewKey !== target.expected.splitViewKey
          );
        });
        if (failed) {
          return `Tab '${failed.tabKey}' did not retain its group and split-view context in the destination Space.`;
        }
        const changedGroup = operation.operation.targets.find(target => {
          if (!target.expected.groupKey) {
            return false;
          }
          return (
            groupFor(
              operation.operation.collectionKey,
              target.expected.groupKey,
            )?.tabKeys.includes(target.tabKey) !== true
          );
        });
        return changedGroup
          ? `Moved tab '${changedGroup.tabKey}' lost its expected group membership.`
          : null;
      }
      case "close": {
        const remaining = operation.operation.targets.find(
          target =>
            tabFor(operation.operation.collectionKey, target.tabKey) !==
            undefined,
        );
        return remaining
          ? `Closed tab '${remaining.tabKey}' remains in the verified snapshot.`
          : null;
      }
    }
  }

  private confirmedMutationResult(
    report: MutationReport,
    prior: SessionModel,
    collectionKey: string,
    requested: RawTab[],
  ): Record<string, unknown> {
    const verified = new SessionModel(prior.nonce, report.verifiedSnapshot);
    if (report.failed.length || report.unattempted.length) {
      throw new ZenMcpError(
        "PARTIAL_APPLY",
        "The browser mutation completed only partially. No rollback was attempted.",
        {
          operation: report.kind,
          succeeded: report.succeeded,
          failed: report.failed,
          unattempted: report.unattempted,
          verified: this.verificationSummary(verified),
          verifiedTabIds: requested
            .filter(tab =>
              verified.snapshot.tabs.some(
                candidate =>
                  candidate.collectionKey === collectionKey &&
                  candidate.key === tab.key,
              ),
            )
            .map(tab => {
              const current = verified.snapshot.tabs.find(
                candidate =>
                  candidate.collectionKey === collectionKey &&
                  candidate.key === tab.key,
              );
              return current ? verified.tabIdFor(current) : tab.key;
            }),
        },
      );
    }
    return {
      status: "applied",
      operation: report.kind,
      succeeded: report.succeeded,
      failed: report.failed,
      unattempted: report.unattempted,
      verified: this.verificationSummary(verified),
    };
  }

  private verificationSummary(model: SessionModel): Record<string, unknown> {
    return {
      collections: model.listCollections().length,
      spaces: model.snapshot.spaces.length,
      tabs: model.snapshot.tabs.filter(tab => !tab.placeholder).length,
      groupCount: model.snapshot.groups.filter(group => group.kind === "group")
        .length,
      folderCount: model.snapshot.groups.filter(group => group.kind === "folder")
        .length,
    };
  }
}
