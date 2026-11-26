import type { SessionModel } from "./state/session.js";
import type {
  NormalizedTab,
  RawGroup,
  TabOutline,
  TabOutlineCollection,
  TabOutlineFolder,
  TabOutlineGroup,
  TabOutlineSpace,
} from "./types.js";

function rawGroupKey(group: RawGroup): string {
  return `${group.collectionKey}\0${group.key}`;
}

function containsTabs(container: RawGroup, child: RawGroup): boolean {
  if (child.tabKeys.length === 0) {
    return false;
  }
  const tabKeys = new Set(container.tabKeys);
  return child.tabKeys.every(key => tabKeys.has(key));
}

export function buildTabOutline(
  model: SessionModel,
  tabs: NormalizedTab[],
): TabOutline {
  const tabsByGroupId = new Map<string, NormalizedTab[]>();
  for (const tab of tabs) {
    if (!tab.group) {
      continue;
    }
    const groupTabs = tabsByGroupId.get(tab.group.groupId) ?? [];
    groupTabs.push(tab);
    tabsByGroupId.set(tab.group.groupId, groupTabs);
  }

  const folders = model.snapshot.groups.filter(group => group.kind === "folder");
  const parentFolderKey = new Map<string, string | null>();
  for (const group of model.snapshot.groups) {
    const candidates = folders
      .filter(
        folder =>
          folder.collectionKey === group.collectionKey &&
          folder.spaceKey === group.spaceKey &&
          folder.key !== group.key &&
          folder.tabKeys.length > 0 &&
          (group.kind === "folder"
            ? folder.tabKeys.length > group.tabKeys.length
            : folder.tabKeys.length >= group.tabKeys.length) &&
          containsTabs(folder, group),
      )
      .sort(
        (left, right) =>
          left.tabKeys.length - right.tabKeys.length ||
          left.key.localeCompare(right.key),
      );
    parentFolderKey.set(
      rawGroupKey(group),
      candidates[0] ? rawGroupKey(candidates[0]) : null,
    );
  }

  function buildGroup(group: RawGroup): TabOutlineGroup | null {
    const groupId = model.groupIdFor(group);
    const groupTabs = tabsByGroupId.get(groupId) ?? [];
    if (groupTabs.length === 0) {
      return null;
    }
    return {
      kind: "group",
      groupId,
      title: group.label,
      color: group.color,
      collapsed: group.collapsed,
      tabs: groupTabs,
    };
  }

  function buildFolder(group: RawGroup): TabOutlineFolder | null {
    const groupId = model.groupIdFor(group);
    const childFolders = folders
      .filter(folder => parentFolderKey.get(rawGroupKey(folder)) === rawGroupKey(group))
      .map(buildFolder)
      .filter((folder): folder is TabOutlineFolder => folder !== null);
    const childGroups = model.snapshot.groups
      .filter(
        candidate =>
          candidate.kind === "group" &&
          candidate.collectionKey === group.collectionKey &&
          candidate.spaceKey === group.spaceKey &&
          parentFolderKey.get(rawGroupKey(candidate)) === rawGroupKey(group),
      )
      .map(buildGroup)
      .filter((child): child is TabOutlineGroup => child !== null);
    const directTabs = tabsByGroupId.get(groupId) ?? [];
    if (
      directTabs.length === 0 &&
      childFolders.length === 0 &&
      childGroups.length === 0
    ) {
      return null;
    }
    return {
      kind: "folder",
      groupId,
      title: group.label,
      color: group.color,
      collapsed: group.collapsed,
      folders: childFolders,
      groups: childGroups,
      tabs: directTabs,
    };
  }

  const spaces = [...model.snapshot.spaces].sort(
    (left, right) =>
      left.collectionKey.localeCompare(right.collectionKey) ||
      left.order - right.order,
  );

  const collections: TabOutlineCollection[] = [];
  for (const collection of model.snapshot.collections) {
    const collectionId = model.collectionIdFor(collection.key);
    const collectionTabs = tabs.filter(tab => tab.collectionId === collectionId);
    if (collectionTabs.length === 0) {
      continue;
    }

    const outlinedSpaces: TabOutlineSpace[] = [];
    for (const space of spaces.filter(
      candidate => candidate.collectionKey === collection.key,
    )) {
      const spaceId = model.spaceIdFor(space);
      const spaceTabs = collectionTabs.filter(tab => tab.spaceId === spaceId);
      if (spaceTabs.length === 0) {
        continue;
      }
      const spaceFolders = folders
        .filter(
          folder =>
            folder.collectionKey === collection.key &&
            folder.spaceKey === space.key &&
            parentFolderKey.get(rawGroupKey(folder)) === null,
        )
        .map(buildFolder)
        .filter((folder): folder is TabOutlineFolder => folder !== null);
      const spaceGroups = model.snapshot.groups
        .filter(
          group =>
            group.collectionKey === collection.key &&
            group.spaceKey === space.key &&
            group.kind === "group" &&
            parentFolderKey.get(rawGroupKey(group)) === null,
        )
        .map(buildGroup)
        .filter((group): group is TabOutlineGroup => group !== null);
      outlinedSpaces.push({
        spaceId,
        name: space.name,
        icon: space.icon,
        active: space.active,
        folders: spaceFolders,
        groups: spaceGroups,
        ungroupedTabs: spaceTabs.filter(tab => tab.group === null),
      });
    }

    collections.push({
      collectionId,
      label: collection.label,
      synced: collection.synced,
      windowIds: collection.windowIds,
      spaces: outlinedSpaces,
      spaceLessTabs: collectionTabs.filter(tab => tab.spaceId === null),
    });
  }

  return { collections };
}

interface TextNode {
  label: string;
  children: TextNode[];
}

function tabNode(tab: NormalizedTab): TextNode {
  return {
    label: `Tab: ${tab.title} [${tab.tabId}] ${tab.url}`,
    children: [],
  };
}

function metadata(color: string | null, collapsed: boolean): string {
  const values = [
    ...(color ? [color] : []),
    ...(collapsed ? ["collapsed"] : []),
  ];
  return values.length > 0 ? ` (${values.join(", ")})` : "";
}

function folderNode(folder: TabOutlineFolder): TextNode {
  return {
    label: `Folder: ${folder.title} [${folder.groupId}]${metadata(folder.color, folder.collapsed)}`,
    children: [
      ...folder.folders.map(folderNode),
      ...folder.groups.map(groupNode),
      ...folder.tabs.map(tabNode),
    ],
  };
}

function groupNode(group: TabOutlineGroup): TextNode {
  return {
    label: `Group: ${group.title} [${group.groupId}]${metadata(group.color, group.collapsed)}`,
    children: group.tabs.map(tabNode),
  };
}

function spaceNode(space: TabOutlineSpace): TextNode {
  return {
    label: `Space: ${space.name} [${space.spaceId}]${space.active ? " (active)" : ""}`,
    children: [
      ...space.folders.map(folderNode),
      ...space.groups.map(groupNode),
      ...(space.ungroupedTabs.length === 0
        ? []
        : [
            {
              label: "Ungrouped",
              children: space.ungroupedTabs.map(tabNode),
            },
          ]),
    ],
  };
}

function collectionNode(collection: TabOutlineCollection): TextNode {
  return {
    label: `${collection.label} [${collection.collectionId}]`,
    children: [
      ...collection.spaces.map(spaceNode),
      ...(collection.spaceLessTabs.length === 0
        ? []
        : [
            {
              label: "Space-less tabs",
              children: collection.spaceLessTabs.map(tabNode),
            },
          ]),
    ],
  };
}

function appendTree(nodes: TextNode[], prefix: string, lines: string[]): void {
  nodes.forEach((node, index) => {
    const last = index === nodes.length - 1;
    lines.push(`${prefix}${last ? "└─" : "├─"} ${node.label}`);
    appendTree(node.children, `${prefix}${last ? "   " : "│  "}`, lines);
  });
}

export function formatTabOutline(outline: TabOutline): string {
  if (outline.collections.length === 0) {
    return "No tabs matched the current filters.";
  }
  const lines: string[] = [];
  for (const collection of outline.collections) {
    lines.push(collection.label);
    appendTree(collectionNode(collection).children, "", lines);
  }
  return lines.join("\n");
}
