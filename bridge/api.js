"use strict";

const { BrowserWindowTracker } = ChromeUtils.importESModule(
  "resource:///modules/BrowserWindowTracker.sys.mjs"
);
const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
  "resource://gre/modules/PrivateBrowsingUtils.sys.mjs"
);

const PROTOCOL_VERSION = 1;
const BRIDGE_VERSION = "0.1.0";
const GROUP_COLORS = new Set([
  "blue",
  "purple",
  "cyan",
  "orange",
  "yellow",
  "pink",
  "green",
  "gray",
  "red",
]);
function connectionPath() {
  const home = Services.dirsvc.get("Home", Ci.nsIFile).path;
  const stateRoot =
    Services.env.get("XDG_STATE_HOME") || PathUtils.join(home, ".local", "state");
  return PathUtils.join(stateRoot, "zen-mcp", "connection.json");
}

function errorEnvelope(error) {
  return {
    ok: false,
    error: {
      code: error?.code || "BRIDGE_PROTOCOL_ERROR",
      message: error?.message || String(error),
      ...(error?.details === undefined ? {} : { details: error.details }),
    },
  };
}

async function run(operation) {
  try {
    return { ok: true, result: await operation() };
  } catch (error) {
    console.error("zen-mcp bridge:", error);
    return errorEnvelope(error);
  }
}

function makeError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  error.details = details;
  return error;
}

function windowId(window) {
  return window.docShell.outerWindowID;
}

function isUnsynced(window) {
  return (
    window.document.documentElement.hasAttribute("zen-unsynced-window") ||
    window.gZenWorkspaces?._zenStartupSyncFlag === "unsynced"
  );
}

function collectionKeyFor(window) {
  return isUnsynced(window) ? `unsynced:${windowId(window)}` : "synced";
}

function tabId(tab) {
  const id = String(tab.id || "");
  if (id) {
    return id;
  }
  const browserId = tab.linkedBrowser?.browserId;
  if (browserId !== undefined && browserId !== null) {
    const ownerWindowId =
      tab.documentGlobal?.docShell?.outerWindowID ??
      tab.ownerGlobal?.docShell?.outerWindowID ??
      0;
    return `local:${ownerWindowId}:${browserId}`;
  }
  throw makeError(
    "UNSUPPORTED_API",
    "A Zen tab has neither a synchronized ID nor a browser ID."
  );
}

function tabUrl(tab) {
  try {
    return tab.linkedBrowser?.currentURI?.spec || "";
  } catch {
    return "";
  }
}

function tabTitle(tab) {
  return tab.label || tab.linkedBrowser?.contentTitle || "";
}

function groupKind(group) {
  if (
    group?.isZenFolder === true ||
    group?.localName === "zen-folder"
  ) {
    return "folder";
  }
  if (group?.localName === "tab-group") {
    return "group";
  }
  return null;
}

function addGroupKind(group, snapshotGroup) {
  return {
    ...snapshotGroup,
    kind: groupKind(group),
  };
}

function sameStringSet(left, right) {
  const leftSorted = Array.from(new Set(left)).sort();
  const rightSorted = Array.from(new Set(right)).sort();
  return (
    leftSorted.length === rightSorted.length &&
    leftSorted.every((value, index) => value === rightSorted[index])
  );
}

function requireMirroredTabContext(existing, current, windowId, tabKey) {
  const fields = [
    "spaceKey",
    "groupKey",
    "splitViewKey",
    "pinned",
    "essential",
    "placeholder",
  ];
  for (const field of fields) {
    if (existing[field] !== current[field]) {
      throw makeError(
        "BRIDGE_PROTOCOL_ERROR",
        "Mirrored copies of a tab have conflicting browser context.",
        {
          tabKey,
          windowId,
          field,
          existing: existing[field],
          current: current[field],
        }
      );
    }
  }
  if (
    !sameStringSet(existing.splitViewTabKeys, current.splitViewTabKeys)
  ) {
    throw makeError(
      "BRIDGE_PROTOCOL_ERROR",
      "Mirrored copies of a tab have conflicting split-view membership.",
      {
        tabKey,
        windowId,
        field: "splitViewTabKeys",
        existing: existing.splitViewTabKeys,
        current: current.splitViewTabKeys,
      }
    );
  }
}

function requireMirroredGroup(existing, current, windowId) {
  const fields = ["spaceKey", "kind", "label", "color", "pinned"];
  for (const field of fields) {
    if (existing[field] !== current[field]) {
      throw makeError(
        "BRIDGE_PROTOCOL_ERROR",
        "Mirrored copies of a tab group have conflicting identity metadata.",
        {
          groupKey: current.key,
          windowId,
          field,
          existing: existing[field],
          current: current[field],
        }
      );
    }
  }
  if (!sameStringSet(existing.tabKeys, current.tabKeys)) {
    throw makeError(
      "BRIDGE_PROTOCOL_ERROR",
      "Mirrored copies of a tab group have conflicting membership.",
      {
        groupKey: current.key,
        windowId,
        field: "tabKeys",
        existing: existing.tabKeys,
        current: current.tabKeys,
      }
    );
  }
}

function splitViewFor(tab) {
  if (tab.splitview) {
    return tab.splitview;
  }
  if (tab.group?.hasAttribute?.("split-view-group")) {
    return tab.group;
  }
  return null;
}

function nativeGroupFor(tab, gBrowser) {
  const group = tab.group;
  if (
    group &&
    gBrowser.isTabGroup(group) &&
    !group.hasAttribute("split-view-group")
  ) {
    return group;
  }
  return null;
}

function nativeOrdinaryGroupFor(tab, gBrowser) {
  const group = nativeGroupFor(tab, gBrowser);
  return group && groupKind(group) === "group" ? group : null;
}

function folderAncestorsForTab(tab) {
  const folders = new Map();
  const starts = new Set([tab, splitViewFor(tab), tab.group]);
  for (const start of starts) {
    let node = start;
    while (node) {
      if (groupKind(node) === "folder") {
        folders.set(node.id, node);
      }
      node = node.parentNode;
    }
  }
  return Array.from(folders.values());
}

function folderContainingTab(tab) {
  const folders = folderAncestorsForTab(tab).sort(
    (left, right) => left.tabs.length - right.tabs.length
  );
  return folders[0] || null;
}

function requireCompleteFolders(resolved) {
  const selected = new Set(resolved.map(item => item.target.tabKey));
  const checked = new Set();
  for (const item of resolved) {
    const folder = folderContainingTab(item.tab);
    if (!folder || checked.has(folder)) {
      continue;
    }
    checked.add(folder);
    const missing = folder.tabs
      .map(tabId)
      .filter(key => !selected.has(key));
    if (missing.length) {
      throw makeError(
        "GROUP_MEMBERSHIP",
        "Select the complete Zen folder before moving any tabs nested inside it.",
        { groupId: folder.id, missingTabKeys: missing }
      );
    }
  }
}

function findFolderMember(resolved) {
  for (const item of resolved) {
    const folder = folderContainingTab(item.tab);
    if (folder) {
      return { item, folder };
    }
  }
  return null;
}

function findPinnedMember(resolved) {
  const item = resolved.find(candidate => candidate.tab.pinned === true);
  return item ? { item } : null;
}

function requireCompleteSplitUnits(resolved) {
  const selected = new Set(resolved.map(item => item.target.tabKey));
  const checked = new Set();
  for (const item of resolved) {
    const split = splitViewFor(item.tab);
    if (!split || checked.has(split)) {
      continue;
    }
    checked.add(split);
    const missing = Array.from(split.tabs)
      .map(tabId)
      .filter(key => !selected.has(key));
    if (missing.length) {
      throw makeError(
        "STALE_PREVIEW",
        "The split-view selection is incomplete. Refresh discovery data and preview again.",
        { missingTabKeys: missing }
      );
    }
  }
}

function requireCompleteNativeGroups(resolved) {
  const selected = new Set(resolved.map(item => item.target.tabKey));
  const checked = new Set();
  for (const item of resolved) {
    const group = nativeGroupFor(item.tab, item.window.gBrowser);
    if (!group || checked.has(group)) {
      continue;
    }
    checked.add(group);
    const missing = group.tabs
      .map(tabId)
      .filter(key => !selected.has(key));
    if (missing.length) {
      throw makeError(
        "GROUP_MEMBERSHIP",
        "Select the complete tab group or Zen folder before changing its tabs.",
        { groupId: group.id, missingTabKeys: missing }
      );
    }
  }
}

function unitFor(item) {
  const split = splitViewFor(item.tab);
  return {
    element: split || item.tab,
    tabKeys: split ? Array.from(split.tabs).map(tabId) : [item.target.tabKey],
  };
}

function uniqueUnits(resolved) {
  const units = [];
  const seen = new Set();
  for (const item of resolved) {
    const unit = unitFor(item);
    if (!seen.has(unit.element)) {
      seen.add(unit.element);
      units.push({ ...unit, item });
    }
  }
  return units;
}

function workspaceMap(gZenWorkspaces) {
  return new Map(
    gZenWorkspaces.getWorkspaces().map(workspace => [workspace.uuid, workspace])
  );
}

function groupState(group) {
  return {
    kind: groupKind(group),
    label: group.label || "",
    color: group.color || null,
    collapsed:
      group.collapsed === true || group.hasAttribute?.("collapsed") === true,
    tabIds: group.tabs.map(tabId).sort(),
  };
}

function groupMatches(snapshot, collectionKey, groupKey, expected) {
  const group = snapshot.groups.find(
    candidate =>
      candidate.collectionKey === collectionKey && candidate.key === groupKey
  );
  if (!group) {
    return {
      ok: false,
      message: "The requested ordinary tab group no longer exists after mutation.",
    };
  }
  if (group.kind !== "group") {
    return {
      ok: false,
      message: "Zen folders are not ordinary tab groups.",
    };
  }
  const actual = {
    label: group.label,
    color: group.color,
    collapsed: group.collapsed,
    tabIds: [...group.tabKeys].sort(),
  };
  if (expected.label !== undefined && actual.label !== expected.label) {
    return {
      ok: false,
      message: `Tab group title was not applied; expected '${expected.label}', found '${actual.label}'.`,
    };
  }
  if (expected.color !== undefined && actual.color !== expected.color) {
    return {
      ok: false,
      message: `Tab group color was not applied; expected '${expected.color ?? "null"}', found '${actual.color ?? "null"}'.`,
    };
  }
  if (
    expected.collapsed !== undefined &&
    actual.collapsed !== expected.collapsed
  ) {
    return {
      ok: false,
      message: `Tab group collapsed state was not applied; expected ${expected.collapsed}, found ${actual.collapsed}.`,
    };
  }
  if (
    expected.tabIds !== undefined &&
    JSON.stringify(actual.tabIds) !==
      JSON.stringify([...expected.tabIds].sort())
  ) {
    return {
      ok: false,
      message: "Tab group membership does not match the requested state.",
    };
  }
  return { ok: true, message: null };
}

async function waitForSpaces(window) {
  const spaces = window.gZenWorkspaces;
  if (!spaces) {
    throw makeError("UNSUPPORTED_API", "Zen Spaces API is not available.");
  }
  if (spaces.promiseInitialized) {
    await spaces.promiseInitialized;
  }
  if (spaces.ensureInitialized) {
    await spaces.ensureInitialized;
  }
  return spaces;
}

async function snapshotInternal() {
  const allWindows = BrowserWindowTracker.getOrderedWindows();
  const normalWindows = [];
  const unsupportedWindows = [];
  for (const window of allWindows) {
    if (PrivateBrowsingUtils.isWindowPrivate(window)) {
      unsupportedWindows.push({ windowId: windowId(window), reason: "PRIVATE" });
      continue;
    }
    if (!window.gBrowser || !window.gZenWorkspaces) {
      unsupportedWindows.push({
        windowId: windowId(window),
        reason: "ZEN_API_UNAVAILABLE",
      });
      continue;
    }
    normalWindows.push(window);
  }

  await Promise.all(
    normalWindows.map(window => waitForSpaces(window).catch(() => null))
  );

  const collections = new Map();
  const spaces = new Map();
  const tabs = new Map();
  const groups = new Map();

  for (const window of normalWindows) {
    if (!window.gBrowser || !window.gZenWorkspaces) {
      continue;
    }
    const collectionKey = collectionKeyFor(window);
    const existingCollection = collections.get(collectionKey);
    if (existingCollection) {
      if (!existingCollection.windowIds.includes(windowId(window))) {
        existingCollection.windowIds.push(windowId(window));
      }
    } else {
      collections.set(collectionKey, {
        key: collectionKey,
        label: isUnsynced(window)
          ? `Unsynced window ${windowId(window)}`
          : "Synced windows",
        synced: !isUnsynced(window),
        windowIds: [windowId(window)],
      });
    }

    const workspaces = window.gZenWorkspaces
      .getWorkspaces()
      .filter(workspace => !workspace.private);
    const byUuid = new Map(
      workspaces.map((workspace, index) => [
        workspace.uuid,
        { workspace, index },
      ])
    );
    const activeUuid = window.gZenWorkspaces.activeWorkspace;
    for (const [uuid, entry] of byUuid) {
      const key = `${collectionKey}\0${uuid}`;
      if (!spaces.has(key)) {
        spaces.set(key, {
          key: uuid,
          collectionKey,
          name: entry.workspace.name || "Space",
          icon: entry.workspace.icon || null,
          order: entry.index,
          active: activeUuid === uuid,
          containerTabId: entry.workspace.containerTabId || 0,
        });
      } else if (activeUuid === uuid) {
        spaces.get(key).active = true;
      }
    }

    const windowTabs = window.gZenWorkspaces.allStoredTabs;
    for (const tab of windowTabs) {
      if (!window.gBrowser.isTab(tab)) {
        continue;
      }
      const id = tabId(tab);
      const key = id;
      const workspaceId = tab.getAttribute("zen-workspace-id") || null;
      const workspace = workspaceId ? byUuid.get(workspaceId)?.workspace : null;
      const nativeGroup = nativeGroupFor(tab, window.gBrowser);
      const split = splitViewFor(tab);
      const splitPeers = split?.tabs ? Array.from(split.tabs) : [];
      const splitKey =
        split?.id ||
        (splitPeers.length ? `split:${splitPeers.map(tabId).sort().join(",")}` : null);
      const target = { windowId: windowId(window), tabId: id };
      const existing = tabs.get(`${collectionKey}\0${key}`);
      if (existing) {
        requireMirroredTabContext(
          existing,
          {
            spaceKey: workspaceId,
            groupKey: nativeGroup?.id || null,
            splitViewKey: splitKey,
            splitViewTabKeys: splitPeers.map(tabId),
            pinned: tab.pinned === true,
            essential: tab.hasAttribute("zen-essential"),
            placeholder: tab.hasAttribute("zen-empty-tab"),
          },
          windowId(window),
          key
        );
        if (
          !existing.targets.some(
            candidate =>
              candidate.windowId === target.windowId &&
              candidate.tabId === target.tabId
          )
        ) {
          existing.targets.push(target);
        }
        existing.active = existing.active || tab.selected === true;
        existing.discarded = existing.discarded || tab.discarded === true;
        continue;
      }
      tabs.set(`${collectionKey}\0${key}`, {
        key,
        collectionKey,
        spaceKey: workspaceId,
        spaceName: workspace?.name || null,
        title: tabTitle(tab),
        url: tabUrl(tab),
        pinned: tab.pinned === true,
        essential: tab.hasAttribute("zen-essential"),
        discarded: tab.discarded === true,
        active: tab.selected === true,
        placeholder: tab.hasAttribute("zen-empty-tab"),
        groupKey: nativeGroup?.id || null,
        splitViewKey: splitKey,
        splitViewTabKeys: splitPeers.map(tabId),
        targets: [target],
      });
    }

    for (const group of window.gZenWorkspaces.allTabGroups) {
      if (!window.gBrowser.isTabGroup(group)) {
        continue;
      }
      if (group.hasAttribute?.("split-view-group")) {
        continue;
      }
      const firstTab = group.tabs[0];
      const spaceKey = firstTab?.getAttribute("zen-workspace-id");
      if (!spaceKey) {
        continue;
      }
      const kind = groupKind(group);
      if (!kind) {
        continue;
      }
      const groupKey = `${collectionKey}\0${group.id}`;
      const tabKeys = group.tabs.map(tabId);
      const nextGroup = addGroupKind(group, {
        key: group.id,
        collectionKey,
        windowId: windowId(window),
        spaceKey,
        label: group.label || "",
        color: group.color || null,
        collapsed:
          group.collapsed === true ||
          group.hasAttribute?.("collapsed") === true,
        pinned:
          group.pinned === true ||
          group.hasAttribute?.("pinned") === true,
        tabKeys,
      });
      const existing = groups.get(groupKey);
      if (existing) {
        requireMirroredGroup(existing, nextGroup, windowId(window));
        continue;
      }
      groups.set(groupKey, nextGroup);
    }
  }

  return {
    zenVersion: Services.appinfo.version,
    bridgeVersion: BRIDGE_VERSION,
    profilePath: PathUtils.profileDir,
    spaces: Array.from(spaces.values()),
    collections: Array.from(collections.values()),
    tabs: Array.from(tabs.values()),
    groups: Array.from(groups.values()),
    unsupportedWindows,
  };
}

function windowsForCollection(collectionKey) {
  return BrowserWindowTracker.getOrderedWindows({ private: false }).filter(
    window =>
      window.gBrowser &&
      window.gZenWorkspaces &&
      collectionKeyFor(window) === collectionKey
  );
}

function windowById(id) {
  return (
    BrowserWindowTracker.getOrderedWindows({ private: false }).find(
      window => windowId(window) === id
    ) || null
  );
}

function findTabInWindow(window, id) {
  return (
    window.gZenWorkspaces.allStoredTabs.find(
      tab => window.gBrowser.isTab(tab) && tabId(tab) === String(id)
    ) || null
  );
}

function currentTabState(tab, window) {
  const split = splitViewFor(tab);
  const splitTabs = split?.tabs ? Array.from(split.tabs) : [];
  return {
    spaceKey: tab.getAttribute("zen-workspace-id") || null,
    groupKey: nativeGroupFor(tab, window.gBrowser)?.id || null,
    folderKeys: folderAncestorsForTab(tab)
      .map(folder => folder.id)
      .sort(),
    splitViewKey:
      split?.id ||
      (splitTabs.length
        ? `split:${splitTabs.map(tabId).sort().join(",")}`
        : null),
    title: tabTitle(tab),
    url: tabUrl(tab),
    pinned: tab.pinned === true,
    essential: tab.hasAttribute("zen-essential"),
  };
}

function sameExpected(actual, expected) {
  return (
    actual.spaceKey === expected.spaceKey &&
    actual.groupKey === expected.groupKey &&
    JSON.stringify(actual.folderKeys) ===
      JSON.stringify(expected.folderKeys || []) &&
    actual.splitViewKey === expected.splitViewKey &&
    actual.title === expected.title &&
    actual.url === expected.url &&
    actual.pinned === expected.pinned &&
    actual.essential === expected.essential
  );
}

function resolveTargets(collectionKey, targets, { windowId = null } = {}) {
  const resolved = [];
  const seen = new Set();
  for (const target of targets) {
    if (seen.has(target.tabKey)) {
      continue;
    }
    let match = null;
    for (const rawTarget of target.targets) {
      if (windowId !== null && rawTarget.windowId !== windowId) {
        continue;
      }
      const window = windowById(rawTarget.windowId);
      if (!window || collectionKeyFor(window) !== collectionKey) {
        continue;
      }
      const tab = findTabInWindow(window, rawTarget.tabId);
      if (tab) {
        match = { window, tab };
        break;
      }
    }
    if (!match) {
      throw makeError(
        "STALE_PREVIEW",
        "A requested tab no longer exists. Refresh discovery data and retry.",
        { tabKey: target.tabKey }
      );
    }
    const actual = currentTabState(match.tab, match.window);
    if (!sameExpected(actual, target.expected)) {
      throw makeError(
        "STALE_PREVIEW",
        "A requested tab changed since validation. Refresh discovery data and retry.",
        { tabKey: target.tabKey, expected: target.expected, actual }
      );
    }
    if (actual.essential) {
      throw makeError("PROTECTED_TAB", "Essential tabs cannot be mutated.", {
        tabKey: target.tabKey,
      });
    }
    seen.add(target.tabKey);
    resolved.push({ ...match, target });
  }
  return resolved;
}

function findCommonWindowId(collectionKey, targets) {
  let candidates = null;
  for (const target of targets) {
    const available = new Set();
    for (const rawTarget of target.targets) {
      const window = windowById(rawTarget.windowId);
      if (
        window &&
        collectionKeyFor(window) === collectionKey &&
        findTabInWindow(window, rawTarget.tabId)
      ) {
        available.add(rawTarget.windowId);
      }
    }
    candidates =
      candidates === null
        ? available
        : new Set([...candidates].filter(id => available.has(id)));
  }
  const result = [...(candidates ?? [])].sort((left, right) => left - right);
  if (!result.length) {
    throw makeError(
      "CROSS_SPACE",
      "Selected tabs do not share a browser window that can own an ordinary tab group."
    );
  }
  return result[0];
}

function allTabGroups(window, windowSpaces) {
  return Array.from(
    new Set([...window.gBrowser.tabGroups, ...windowSpaces.allTabGroups])
  );
}

function findGroup(collectionKey, groupKey) {
  for (const window of windowsForCollection(collectionKey)) {
    const group = allTabGroups(window, window.gZenWorkspaces).find(
      candidate => candidate.id === groupKey
    );
    if (group) {
      return { window, group };
    }
  }
  return null;
}

async function verifyTabs(kind, resolved, successPredicate, createdResource) {
  const snapshot = await snapshotInternal();
  const currentKeys = new Set(
    snapshot.tabs.map(tab => `${tab.collectionKey}\0${tab.key}`)
  );
  const succeeded = [];
  const failed = [];
  const seen = new Set();
  for (const item of resolved) {
    if (seen.has(item.target.tabKey)) {
      continue;
    }
    seen.add(item.target.tabKey);
    const key = `${item.target.collectionKey}\0${item.target.tabKey}`;
    let success = false;
    try {
      success = successPredicate(item, snapshot);
    } catch {
      success = false;
    }
    if (success || (kind === "close" && !currentKeys.has(key))) {
      if (!succeeded.includes(item.target.tabKey)) {
        succeeded.push(item.target.tabKey);
      }
    } else {
      failed.push({
        tabKey: item.target.tabKey,
        message: "Browser verification shows the requested change did not apply.",
      });
    }
  }
  return {
    kind,
    succeeded,
    failed,
    unattempted: [],
    ...(createdResource ? { createdResource } : {}),
    verifiedSnapshot: snapshot,
  };
}

function addRuntimeFailure(failed, tabKey, error) {
  failed.push({
    tabKey,
    message: error?.message || String(error),
  });
}

function finalizeRuntimeReport(report, attempted, allTargets, runtimeFailures) {
  const attemptedKeys = new Set(attempted);
  const allKeys = allTargets.map(target => target.tabKey);
  const succeededKeys = new Set(report.succeeded);
  const attemptedFailed = report.failed.filter(
    failure => !failure.tabKey || attemptedKeys.has(failure.tabKey)
  );
  const unattempted = new Set(report.unattempted);
  for (const failure of report.failed) {
    if (
      failure.tabKey &&
      !attemptedKeys.has(failure.tabKey) &&
      !succeededKeys.has(failure.tabKey)
    ) {
      unattempted.add(failure.tabKey);
    }
  }
  for (const key of allKeys) {
    if (!attemptedKeys.has(key) && !succeededKeys.has(key)) {
      unattempted.add(key);
    }
  }
  const failureByKey = new Map(
    attemptedFailed.map(failure => [failure.tabKey, failure])
  );
  for (const failure of runtimeFailures) {
    if (failure.tabKey && !attemptedKeys.has(failure.tabKey)) {
      continue;
    }
    const existing = failureByKey.get(failure.tabKey);
    if (existing) {
      if (failure.message && !existing.message.includes(failure.message)) {
        existing.message = `${existing.message}; ${failure.message}`;
      }
    } else {
      attemptedFailed.push(failure);
      failureByKey.set(failure.tabKey, failure);
    }
  }
  for (const key of attemptedKeys) {
    if (
      !allKeys.includes(key) ||
      succeededKeys.has(key) ||
      failureByKey.has(key)
    ) {
      continue;
    }
    const failure = {
      tabKey: key,
      message: "The requested change was not verified after execution.",
    };
    attemptedFailed.push(failure);
    failureByKey.set(key, failure);
  }
  report.unattempted = [...unattempted].filter(
    key => !succeededKeys.has(key) && !failureByKey.has(key)
  );
  report.failed = attemptedFailed;
  report.succeeded = allTargets
    .map(target => target.tabKey)
    .filter(
      (key, index, keys) =>
        keys.indexOf(key) === index && succeededKeys.has(key)
    );
  return report;
}

function attemptUnit(unit, attempted) {
  for (const key of unit.tabKeys) {
    if (!attempted.includes(key)) {
      attempted.push(key);
    }
  }
}

async function createSpace(operation) {
  const windows = windowsForCollection(operation.collectionKey);
  if (!windows.length) {
    throw makeError("UNKNOWN_ID", "The requested collection is no longer available.");
  }
  const window = windows[0];
  const spaces = await waitForSpaces(window);
  const currentKeys = spaces
    .getWorkspaces()
    .map(workspace => workspace.uuid)
    .sort();
  const expected = [...operation.expectedSpaceKeys].sort();
  if (JSON.stringify(currentKeys) !== JSON.stringify(expected)) {
    throw makeError(
      "STALE_PREVIEW",
      "The collection's Spaces changed before creation."
    );
  }
  const created = await spaces.createAndSaveWorkspace(
    operation.name,
    operation.icon || undefined,
    true,
    0,
    { insertAfterId: operation.insertAfterSpaceKey }
  );
  if (!created) {
    throw makeError("UNSUPPORTED_API", "Zen did not create the requested Space.");
  }
  return {
    kind: "create_space",
    succeeded: [],
    failed: [],
    unattempted: [],
    createdResource: { kind: "space", key: created.uuid },
    verifiedSnapshot: await snapshotInternal(),
  };
}

async function createGroup(operation) {
  const commonWindowId = findCommonWindowId(
    operation.collectionKey,
    operation.targets
  );
  const resolved = resolveTargets(operation.collectionKey, operation.targets, {
    windowId: commonWindowId,
  });
  requireCompleteSplitUnits(resolved);
  const window = windowById(commonWindowId);
  if (!window) {
    throw makeError(
      "STALE_PREVIEW",
      "The browser window selected for grouping is no longer available."
    );
  }
  if (resolved.some(item => currentTabState(item.tab, item.window).spaceKey !== operation.spaceKey)) {
    throw makeError("CROSS_SPACE", "All grouped tabs must be in one Space.");
  }
  const folderMember = findFolderMember(resolved);
  if (folderMember) {
    throw makeError(
      "GROUP_MEMBERSHIP",
      "Zen folders are not ordinary tab groups. Select tabs outside Zen folders before creating a tab group.",
      {
        groupId: folderMember.folder.id,
        tabKey: folderMember.item.target.tabKey,
      }
    );
  }
  const pinnedMember = findPinnedMember(resolved);
  if (pinnedMember) {
    throw makeError(
      "GROUP_MEMBERSHIP",
      "Pinned tabs cannot be members of ordinary tab groups because Zen hides those groups when pinned tabs are collapsed. Unpin or exclude pinned tabs.",
      { tabKey: pinnedMember.item.target.tabKey }
    );
  }
  requireCompleteNativeGroups(resolved);
  const existingGroup = resolved
    .map(item => nativeOrdinaryGroupFor(item.tab, window.gBrowser))
    .find(Boolean);
  if (existingGroup) {
    throw makeError(
      "GROUP_MEMBERSHIP",
      "Selected tabs are already in an ordinary tab group. Use update_tab_group or ungroup_tabs instead.",
      { groupId: existingGroup.id }
    );
  }
  const attempted = [];
  const runtimeFailures = [];
  let createdGroup = null;
  try {
    const units = uniqueUnits(resolved);
    for (const unit of units) {
      attemptUnit(unit, attempted);
    }
    const first = resolved[0];
    const insertBefore = nativeGroupFor(first.tab, window.gBrowser) || first.tab;
    createdGroup = window.gBrowser.addTabGroup(
      units.map(unit => unit.element),
      {
        label: operation.label,
        color: operation.color || undefined,
        insertBefore,
      }
    );
    if (!createdGroup) {
      throw makeError(
        "PROTECTED_TAB",
        "Zen could not group the selected tabs. Pinned or protected tabs may be unsupported."
      );
    }
    if (groupKind(createdGroup) !== "group") {
      throw makeError(
        "GROUP_MEMBERSHIP",
        "Zen did not create an ordinary tab group."
      );
    }
    createdGroup.collapsed = false;
    createdGroup.removeAttribute?.("collapsed");
  } catch (error) {
    const failedKey =
      attempted[attempted.length - 1] || resolved[0]?.target.tabKey;
    if (failedKey) {
      addRuntimeFailure(runtimeFailures, failedKey, error);
    } else {
      throw error;
    }
  }
  const report = await verifyTabs(
    "create_group",
    resolved,
    item =>
      createdGroup !== null &&
      currentTabState(item.tab, item.window).groupKey === createdGroup.id,
    createdGroup
      ? { kind: "group", key: createdGroup.id }
      : undefined
  );
  if (createdGroup) {
    const metadata = groupMatches(
      report.verifiedSnapshot,
      operation.collectionKey,
      createdGroup.id,
      {
        label: operation.label,
        ...(operation.color === null ? {} : { color: operation.color }),
        collapsed: false,
        tabIds: resolved.map(item => item.target.tabKey),
      }
    );
    if (!metadata.ok) {
      for (const item of resolved) {
        addRuntimeFailure(runtimeFailures, item.target.tabKey, {
          message: metadata.message,
        });
      }
    }
  }
  return finalizeRuntimeReport(
    report,
    attempted,
    operation.targets,
    runtimeFailures
  );
}

async function updateGroup(operation) {
  const found = findGroup(operation.collectionKey, operation.groupKey);
  if (!found) {
    throw makeError(
      "STALE_PREVIEW",
      "The requested ordinary tab group no longer exists."
    );
  }
  if (groupKind(found.group) !== "group") {
    throw makeError(
      "GROUP_MEMBERSHIP",
      "Zen folders are not ordinary tab groups and cannot be updated with update_tab_group.",
      { groupId: operation.groupKey }
    );
  }
  const current = groupState(found.group);
  const expected = operation.expectedGroup;
  if (
    current.label !== expected.label ||
    current.color !== expected.color ||
    current.collapsed !== expected.collapsed ||
    JSON.stringify(current.tabIds) !== JSON.stringify([...expected.tabKeys].sort())
  ) {
    throw makeError("STALE_PREVIEW", "The tab group changed before update.");
  }
  if (
    (operation.label !== undefined && typeof operation.label !== "string") ||
    (operation.collapsed !== undefined &&
      typeof operation.collapsed !== "boolean") ||
    (operation.color !== undefined &&
      operation.color !== null &&
      !GROUP_COLORS.has(operation.color))
  ) {
    throw makeError("INVALID_REQUEST", "The tab group update is invalid.");
  }

  const additions = operation.addTargets?.length
    ? resolveTargets(operation.collectionKey, operation.addTargets, {
        windowId: windowId(found.window),
      })
    : [];
  const removals = operation.removeTargets?.length
    ? resolveTargets(operation.collectionKey, operation.removeTargets, {
        windowId: windowId(found.window),
      })
    : [];
  requireCompleteSplitUnits(additions);
  requireCompleteSplitUnits(removals);
  const folderAddition = findFolderMember(additions);
  if (folderAddition) {
    throw makeError(
      "GROUP_MEMBERSHIP",
      "Zen folders are not ordinary tab groups. Tabs inside a Zen folder cannot be added with update_tab_group.",
      {
        groupId: folderAddition.folder.id,
        tabKey: folderAddition.item.target.tabKey,
      }
    );
  }
  const pinnedAddition = findPinnedMember(additions);
  if (pinnedAddition) {
    throw makeError(
      "GROUP_MEMBERSHIP",
      "Pinned tabs cannot be members of ordinary tab groups because Zen hides those groups when pinned tabs are collapsed. Unpin or exclude pinned tabs.",
      { tabKey: pinnedAddition.item.target.tabKey }
    );
  }
  const folderRemoval = findFolderMember(removals);
  if (folderRemoval) {
    throw makeError(
      "GROUP_MEMBERSHIP",
      "Tabs inside a Zen folder cannot be removed with update_tab_group.",
      {
        groupId: folderRemoval.folder.id,
        tabKey: folderRemoval.item.target.tabKey,
      }
    );
  }
  requireCompleteNativeGroups(additions);
  if (
    additions.some(
      item =>
        currentTabState(item.tab, item.window).spaceKey !== expected.spaceKey
    )
  ) {
    throw makeError(
      "CROSS_SPACE",
      "Added tabs must be available in the group's Space and window."
    );
  }
  for (const item of removals) {
    if (nativeGroupFor(item.tab, item.window.gBrowser)?.id !== found.group.id) {
      throw makeError(
        "GROUP_MEMBERSHIP",
        "A tab requested for removal is not in the target group.",
        { tabKey: item.target.tabKey }
      );
    }
  }
  const additionKeys = new Set(additions.map(item => item.target.tabKey));
  if (removals.some(item => additionKeys.has(item.target.tabKey))) {
    throw makeError(
      "INVALID_REQUEST",
      "A tab cannot be added to and removed from the same group."
    );
  }

  const attempted = [];
  const runtimeFailures = [];
  const expectedTabIds = new Set(current.tabIds);
  for (const item of removals) {
    expectedTabIds.delete(item.target.tabKey);
  }
  for (const item of additions) {
    expectedTabIds.add(item.target.tabKey);
  }
  try {
    attempted.push(operation.groupKey);
    if (operation.label !== undefined) {
      found.group.label = operation.label;
    }
    if (operation.color !== undefined) {
      found.group.color = operation.color;
    }
    if (operation.collapsed !== undefined) {
      found.group.collapsed = operation.collapsed;
    }
    for (const unit of uniqueUnits(additions)) {
      attemptUnit(unit, attempted);
      found.window.gBrowser.moveTabToExistingGroup(unit.item.tab, found.group);
    }
    for (const unit of uniqueUnits(removals)) {
      attemptUnit(unit, attempted);
      const split = splitViewFor(unit.item.tab);
      if (split) {
        found.window.gBrowser.ungroupSplitView(split);
      } else {
        found.window.gBrowser.ungroupTab(unit.item.tab);
      }
    }
  } catch (error) {
    const failedKey = attempted[attempted.length - 1] || operation.groupKey;
    addRuntimeFailure(runtimeFailures, failedKey, error);
  }
  const removalKeys = new Set(removals.map(item => item.target.tabKey));
  const report = await verifyTabs(
    "update_group",
    [...additions, ...removals],
    (item, snapshot) => {
      const tab = snapshot.tabs.find(
        candidate =>
          candidate.collectionKey === operation.collectionKey &&
          candidate.key === item.target.tabKey
      );
      if (!tab) {
        return false;
      }
      if (removalKeys.has(item.target.tabKey)) {
        return tab.groupKey !== operation.groupKey;
      }
      return tab.groupKey === operation.groupKey;
    }
  );
  const metadata = groupMatches(
    report.verifiedSnapshot,
    operation.collectionKey,
    operation.groupKey,
    {
      label: operation.label ?? expected.label,
      color:
        operation.color === undefined ? expected.color : operation.color,
      collapsed: operation.collapsed ?? expected.collapsed,
      tabIds: [...expectedTabIds],
    }
  );
  if (!metadata.ok) {
    addRuntimeFailure(runtimeFailures, operation.groupKey, {
      message: metadata.message,
    });
  }
  const allTargets = [
    ...(operation.addTargets || []),
    ...(operation.removeTargets || []),
  ];
  return finalizeRuntimeReport(
    report,
    attempted,
    allTargets,
    runtimeFailures
  );
}

async function ungroup(operation) {
  const resolved = resolveTargets(operation.collectionKey, operation.targets);
  requireCompleteSplitUnits(resolved);
  const folderMember = findFolderMember(resolved);
  if (folderMember) {
    throw makeError(
      "GROUP_MEMBERSHIP",
      "Zen folders are not ordinary tab groups and cannot be ungrouped with ungroup_tabs.",
      {
        groupId: folderMember.folder.id,
        tabKey: folderMember.item.target.tabKey,
      }
    );
  }
  if (resolved.some(item => !currentTabState(item.tab, item.window).groupKey)) {
    throw makeError(
      "GROUP_MEMBERSHIP",
      "Every requested tab must currently belong to an ordinary tab group."
    );
  }
  const attempted = [];
  const runtimeFailures = [];
  for (const unit of uniqueUnits(resolved)) {
    try {
      attemptUnit(unit, attempted);
      const split = splitViewFor(unit.item.tab);
      if (split) {
        unit.item.window.gBrowser.ungroupSplitView(split);
      } else {
        unit.item.window.gBrowser.ungroupTab(unit.item.tab);
      }
    } catch (error) {
      const failedKey =
        attempted[attempted.length - 1] || unit.item.target.tabKey;
      addRuntimeFailure(runtimeFailures, failedKey, error);
      break;
    }
  }
  const report = await verifyTabs(
    "ungroup",
    resolved,
    (item, snapshot) =>
      snapshot.tabs.find(
        candidate =>
          candidate.collectionKey === operation.collectionKey &&
          candidate.key === item.target.tabKey
      )?.groupKey == null
  );
  return finalizeRuntimeReport(
    report,
    attempted,
    operation.targets,
    runtimeFailures
  );
}

function unpinTabPreservingOrdinaryGroup(item) {
  const { tab, window } = item;
  const group = nativeOrdinaryGroupFor(tab, window.gBrowser);
  const folders = window.gZenFolders;
  const strip = window.gZenWorkspaces?.activeWorkspaceStrip;
  if (
    !group ||
    !folders ||
    typeof folders.handleTabUnpin !== "function" ||
    !strip
  ) {
    window.gBrowser.unpinTab(tab);
    return;
  }

  const handleTabUnpin = folders.handleTabUnpin;
  folders.handleTabUnpin = function (candidate) {
    if (candidate !== tab) {
      return handleTabUnpin.call(this, candidate);
    }

    // Native unpinning ungroups ordinary tabs. Mark the group unpinned and
    // move the whole group with it so its members and identity are retained.
    group.pinned = false;
    strip.prepend(group);
    window.gBrowser.tabContainer._invalidateCachedTabs?.();
    return true;
  };

  try {
    window.gBrowser.unpinTab(tab);
  } finally {
    folders.handleTabUnpin = handleTabUnpin;
  }
}

async function unpin(operation) {
  const resolved = resolveTargets(operation.collectionKey, operation.targets);
  const folderMember = findFolderMember(resolved);
  if (folderMember) {
    throw makeError(
      "GROUP_MEMBERSHIP",
      "Zen folders are not ordinary tab groups and tabs inside them cannot be unpinned with unpin_tabs.",
      {
        groupId: folderMember.folder.id,
        tabKey: folderMember.item.target.tabKey,
      }
    );
  }
  const splitMember = resolved.find(item => splitViewFor(item.tab));
  if (splitMember) {
    throw makeError(
      "INVALID_REQUEST",
      "Split views cannot be unpinned as individual tabs.",
      { tabKey: splitMember.target.tabKey }
    );
  }
  const unpinnedMember = resolved.find(
    item => currentTabState(item.tab, item.window).pinned !== true
  );
  if (unpinnedMember) {
    throw makeError(
      "INVALID_REQUEST",
      "Every requested tab must currently be pinned.",
      { tabKey: unpinnedMember.target.tabKey }
    );
  }
  const attempted = [];
  const runtimeFailures = [];
  for (const unit of uniqueUnits(resolved)) {
    try {
      attemptUnit(unit, attempted);
      unpinTabPreservingOrdinaryGroup(unit.item);
    } catch (error) {
      const failedKey =
        attempted[attempted.length - 1] || unit.item.target.tabKey;
      addRuntimeFailure(runtimeFailures, failedKey, error);
      break;
    }
  }
  const report = await verifyTabs(
    "unpin",
    resolved,
    (item, snapshot) => {
      const tab = snapshot.tabs.find(
        candidate =>
          candidate.collectionKey === operation.collectionKey &&
          candidate.key === item.target.tabKey
      );
      if (
        !tab ||
        tab.pinned ||
        tab.url !== item.target.expected.url ||
        tab.spaceKey !== item.target.expected.spaceKey ||
        tab.groupKey !== item.target.expected.groupKey ||
        tab.splitViewKey !== item.target.expected.splitViewKey
      ) {
        return false;
      }
      const nestedInFolder = snapshot.groups.some(
        group =>
          group.collectionKey === operation.collectionKey &&
          group.kind === "folder" &&
          group.tabKeys.includes(item.target.tabKey)
      );
      const groupStillPinned =
        item.target.expected.groupKey !== null &&
        snapshot.groups.find(
          group =>
            group.collectionKey === operation.collectionKey &&
            group.key === item.target.expected.groupKey
        )?.pinned === true;
      return !nestedInFolder && !groupStillPinned;
    }
  );
  return finalizeRuntimeReport(
    report,
    attempted,
    operation.targets,
    runtimeFailures
  );
}

async function move(operation) {
  const resolved = resolveTargets(operation.collectionKey, operation.targets);
  requireCompleteSplitUnits(resolved);
  requireCompleteNativeGroups(resolved);
  requireCompleteFolders(resolved);
  const windows = windowsForCollection(operation.collectionKey);
  if (
    !windows.some(window =>
      window.gZenWorkspaces
        .getWorkspaces()
        .some(workspace => workspace.uuid === operation.destinationSpaceKey)
    )
  ) {
    throw makeError(
      "UNKNOWN_ID",
      "The destination Space is no longer available in this collection."
    );
  }
  const attempted = [];
  const runtimeFailures = [];
  for (const unit of uniqueUnits(resolved)) {
    try {
      attemptUnit(unit, attempted);
      if (
        currentTabState(unit.item.tab, unit.item.window).spaceKey !==
        operation.destinationSpaceKey
      ) {
        const moved = unit.item.window.gZenWorkspaces.moveTabsToWorkspace(
          [unit.item.tab],
          operation.destinationSpaceKey
        );
        if (moved === false) {
          throw makeError(
            "UNSUPPORTED_API",
            "Zen did not move the requested tab."
          );
        }
      }
    } catch (error) {
      const failedKey =
        attempted[attempted.length - 1] || unit.item.target.tabKey;
      addRuntimeFailure(runtimeFailures, failedKey, error);
      break;
    }
  }
  const report = await verifyTabs(
    "move",
    resolved,
    (item, snapshot) =>
      snapshot.tabs.find(
        candidate =>
          candidate.collectionKey === operation.collectionKey &&
          candidate.key === item.target.tabKey
      )?.spaceKey === operation.destinationSpaceKey
  );
  return finalizeRuntimeReport(
    report,
    attempted,
    operation.targets,
    runtimeFailures
  );
}

async function close(operation) {
  const resolved = resolveTargets(operation.collectionKey, operation.targets);
  requireCompleteSplitUnits(resolved);
  const byWindow = new Map();
  for (const unit of uniqueUnits(resolved)) {
    if (!byWindow.has(unit.item.window)) {
      byWindow.set(unit.item.window, []);
    }
    const entry = byWindow.get(unit.item.window);
    entry.push(unit);
  }
  const attempted = [];
  const runtimeFailures = [];
  for (const [window, units] of byWindow) {
    try {
      for (const unit of units) {
        attemptUnit(unit, attempted);
      }
      const tabs = [];
      for (const unit of units) {
        for (const key of unit.tabKeys) {
          const tab = findTabInWindow(window, key);
          if (!tab) {
            throw makeError(
              "STALE_PREVIEW",
              "A split-view member disappeared before it could be closed.",
              { tabKey: key }
            );
          }
          tabs.push(tab);
        }
      }
      window.gBrowser.removeTabs(
        tabs,
        {
          animate: false,
          closeWindowWithLastTab: false,
        }
      );
    } catch (error) {
      const failedKey = attempted[attempted.length - 1];
      if (failedKey) {
        addRuntimeFailure(runtimeFailures, failedKey, error);
      } else {
        throw error;
      }
      break;
    }
  }
  const report = await verifyTabs("close", resolved, () => false);
  return finalizeRuntimeReport(
    report,
    attempted,
    operation.targets,
    runtimeFailures
  );
}

async function mutateInternal(operation) {
  if (!operation || typeof operation.kind !== "string" || !operation.operation) {
    throw makeError("INVALID_REQUEST", "A mutation operation is required.");
  }
  switch (operation.kind) {
    case "create_space":
      return createSpace(operation.operation);
    case "create_group":
      return createGroup(operation.operation);
    case "update_group":
      return updateGroup(operation.operation);
    case "ungroup":
      return ungroup(operation.operation);
    case "unpin":
      return unpin(operation.operation);
    case "move":
      return move(operation.operation);
    case "close":
      return close(operation.operation);
    default:
      throw makeError(
        "INVALID_REQUEST",
        `Unknown mutation kind '${operation.kind}'.`
      );
  }
}

this.zenMcp = class extends ExtensionAPI {
  getAPI() {
    return {
      zenMcp: {
        async getConnection() {
          const path = connectionPath();
          if (!(await IOUtils.exists(path))) {
            return null;
          }
          try {
            const connection = await IOUtils.readJSON(path);
            if (
              connection?.protocol === PROTOCOL_VERSION &&
              connection.host === "127.0.0.1" &&
              typeof connection.port === "number" &&
              typeof connection.token === "string"
            ) {
              return connection;
            }
          } catch {
            return null;
          }
          return null;
        },

        async snapshot() {
          return run(snapshotInternal);
        },

        async mutate(operation) {
          return run(() => mutateInternal(operation));
        },
      },
    };
  }
};
