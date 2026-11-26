export const PROTOCOL_VERSION = 1;
export const PREVIEW_TTL_MS = 120_000;

export type ErrorCode =
  | "BRIDGE_UNAVAILABLE"
  | "SERVER_ALREADY_RUNNING"
  | "UNSUPPORTED_ZEN_VERSION"
  | "UNSUPPORTED_API"
  | "UNKNOWN_ID"
  | "INVALID_REQUEST"
  | "CROSS_COLLECTION"
  | "CROSS_SPACE"
  | "PROTECTED_TAB"
  | "GROUP_MEMBERSHIP"
  | "STALE_PREVIEW"
  | "PREVIEW_EXPIRED"
  | "PREVIEW_REPLAY"
  | "INVALID_CONFIRMATION_TOKEN"
  | "PARTIAL_APPLY"
  | "BRIDGE_PROTOCOL_ERROR";

export interface RawTarget {
  windowId: number;
  tabId: string;
}

export interface RawCollection {
  key: string;
  label: string;
  synced: boolean;
  windowIds: number[];
}

export interface RawSpace {
  key: string;
  collectionKey: string;
  name: string;
  icon: string | null;
  order: number;
  active: boolean;
  containerTabId: number;
}

export interface RawTab {
  key: string;
  collectionKey: string;
  spaceKey: string | null;
  spaceName: string | null;
  title: string;
  url: string;
  pinned: boolean;
  essential: boolean;
  discarded: boolean;
  active: boolean;
  placeholder: boolean;
  groupKey: string | null;
  splitViewKey: string | null;
  splitViewTabKeys: string[];
  targets: RawTarget[];
}

/**
 * Bridge discovery must classify a folder only when `group.isZenFolder` is
 * true or `group.localName === "zen-folder"`. An ordinary group requires
 * `group.localName === "tab-group"`; `gBrowser.isTabGroup(group)` alone is not
 * sufficient because Zen represents both kinds through the tab-group API.
 */
export type GroupKind = "group" | "folder";

export interface RawGroup {
  key: string;
  collectionKey: string;
  windowId: number;
  spaceKey: string;
  kind: GroupKind;
  label: string;
  color: string | null;
  collapsed: boolean;
  pinned?: boolean | undefined;
  tabKeys: string[];
}

export interface UnsupportedWindow {
  windowId: number;
  reason: "PRIVATE" | "ZEN_API_UNAVAILABLE";
}

export interface RawSnapshot {
  zenVersion: string;
  bridgeVersion: string;
  profilePath: string;
  spaces: RawSpace[];
  collections: RawCollection[];
  tabs: RawTab[];
  groups: RawGroup[];
  unsupportedWindows: UnsupportedWindow[];
}

export interface BridgeHello {
  type: "hello";
  protocol: number;
  token: string;
  bridgeVersion: string;
  zenVersion: string;
  profilePath: string;
}

export interface BridgeRequest {
  type: "request";
  id: string;
  method: string;
  params: unknown;
}

export interface BridgeResponse {
  type: "response";
  id: string;
  ok: boolean;
  result?: unknown;
  error?: {
    code: ErrorCode;
    message: string;
    details?: unknown;
  };
}

export interface MutationTarget {
  collectionKey: string;
  tabKey: string;
  targets: RawTarget[];
  expected: {
    spaceKey: string | null;
    groupKey: string | null;
    folderKeys: string[];
    splitViewKey: string | null;
    title: string;
    url: string;
    pinned: boolean;
    essential: boolean;
  };
}

export interface CreateGroupOperation {
  collectionKey: string;
  spaceKey: string;
  targets: MutationTarget[];
  label: string;
  color: string | null;
}

export interface CreateSpaceOperation {
  collectionKey: string;
  name: string;
  icon: string | null;
  insertAfterSpaceKey: string | null;
  expectedSpaceKeys: string[];
}

export interface UpdateGroupOperation {
  collectionKey: string;
  groupKey: string;
  expectedGroup: {
    spaceKey: string;
    label: string;
    color: string | null;
    collapsed: boolean;
    tabKeys: string[];
  };
  label?: string;
  color?: string | null;
  collapsed?: boolean;
  addTargets?: MutationTarget[];
  removeTargets?: MutationTarget[];
}

export interface UngroupOperation {
  collectionKey: string;
  targets: MutationTarget[];
}

export interface UnpinOperation {
  collectionKey: string;
  targets: MutationTarget[];
}

export interface MoveOperation {
  collectionKey: string;
  destinationSpaceKey: string;
  targets: MutationTarget[];
}

export interface CloseOperation {
  collectionKey: string;
  targets: MutationTarget[];
}

export type MutationOperation =
  | { kind: "create_space"; operation: CreateSpaceOperation }
  | { kind: "create_group"; operation: CreateGroupOperation }
  | { kind: "update_group"; operation: UpdateGroupOperation }
  | { kind: "ungroup"; operation: UngroupOperation }
  | { kind: "unpin"; operation: UnpinOperation }
  | { kind: "move"; operation: MoveOperation }
  | { kind: "close"; operation: CloseOperation };

export interface MutationReport {
  kind: MutationOperation["kind"];
  succeeded: string[];
  failed: { tabKey: string; message: string }[];
  unattempted: string[];
  createdResource?: { kind: "space" | "group"; key: string } | undefined;
  verifiedSnapshot: RawSnapshot;
}

export interface NormalizedSpace {
  spaceId: string;
  collectionId: string;
  name: string;
  icon: string | null;
  order: number;
  active: boolean;
  containerTabId: number;
}

export interface NormalizedTab {
  tabId: string;
  collectionId: string;
  spaceId: string | null;
  spaceName: string | null;
  title: string;
  url: string;
  pinned: boolean;
  essential: boolean;
  discarded: boolean;
  active: boolean;
  placeholder: boolean;
  group:
    | {
        groupId: string;
        kind: GroupKind;
        title: string;
        color: string | null;
        collapsed: boolean;
      }
    | null;
  mirrorCount: number;
  windowIds: number[];
}

export interface NormalizedGroup {
  groupId: string;
  collectionId: string;
  spaceId: string;
  kind: GroupKind;
  title: string;
  color: string | null;
  collapsed: boolean;
  memberTabIds: string[];
}

export interface TabOutlineGroup {
  kind: "group";
  groupId: string;
  title: string;
  color: string | null;
  collapsed: boolean;
  tabs: NormalizedTab[];
}

export interface TabOutlineFolder {
  kind: "folder";
  groupId: string;
  title: string;
  color: string | null;
  collapsed: boolean;
  folders: TabOutlineFolder[];
  groups: TabOutlineGroup[];
  tabs: NormalizedTab[];
}

export interface TabOutlineSpace {
  spaceId: string;
  name: string;
  icon: string | null;
  active: boolean;
  folders: TabOutlineFolder[];
  groups: TabOutlineGroup[];
  ungroupedTabs: NormalizedTab[];
}

export interface TabOutlineCollection {
  collectionId: string;
  label: string;
  synced: boolean;
  windowIds: number[];
  spaces: TabOutlineSpace[];
  spaceLessTabs: NormalizedTab[];
}

export interface TabOutline {
  collections: TabOutlineCollection[];
}

export interface CollectionStatus {
  collectionId: string;
  label: string;
  synced: boolean;
  windowIds: number[];
  tabCount: number;
  spaceCount: number;
  groupCount: number;
  folderCount: number;
}
