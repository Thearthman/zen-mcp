import { z } from "zod";

const nonNegativeInteger = z.number().int().nonnegative();

export const rawTargetSchema = z
  .object({
    windowId: nonNegativeInteger,
    tabId: z.string().min(1),
  })
  .strict();

export const rawCollectionSchema = z
  .object({
    key: z.string().min(1),
    label: z.string(),
    synced: z.boolean(),
    windowIds: z.array(nonNegativeInteger),
  })
  .strict();

export const rawSpaceSchema = z
  .object({
    key: z.string().min(1),
    collectionKey: z.string().min(1),
    name: z.string(),
    icon: z.string().nullable(),
    order: z.number().int(),
    active: z.boolean(),
    containerTabId: z.number().int(),
  })
  .strict();

export const rawTabSchema = z
  .object({
    key: z.string().min(1),
    collectionKey: z.string().min(1),
    spaceKey: z.string().nullable(),
    spaceName: z.string().nullable(),
    title: z.string(),
    url: z.string(),
    pinned: z.boolean(),
    essential: z.boolean(),
    discarded: z.boolean(),
    active: z.boolean(),
    placeholder: z.boolean(),
    groupKey: z.string().nullable(),
    splitViewKey: z.string().nullable(),
    splitViewTabKeys: z.array(z.string()),
    targets: z.array(rawTargetSchema).min(1),
  })
  .strict();

export const groupKindSchema = z.enum(["group", "folder"]);

export const rawGroupSchema = z
  .object({
    key: z.string().min(1),
    collectionKey: z.string().min(1),
    windowId: nonNegativeInteger,
    spaceKey: z.string().min(1),
    kind: groupKindSchema,
    label: z.string(),
    color: z.string().nullable(),
    collapsed: z.boolean(),
    pinned: z.boolean().optional(),
    tabKeys: z.array(z.string()),
  })
  .strict();

const rawSnapshotShapeSchema = z
  .object({
    zenVersion: z.string(),
    bridgeVersion: z.string(),
    profilePath: z.string(),
    spaces: z.array(rawSpaceSchema),
    collections: z.array(rawCollectionSchema),
    tabs: z.array(rawTabSchema),
    groups: z.array(rawGroupSchema),
    unsupportedWindows: z.array(
      z
        .object({
          windowId: nonNegativeInteger,
          reason: z.enum(["PRIVATE", "ZEN_API_UNAVAILABLE"]),
        })
        .strict(),
    ),
  })
  .strict();

export const rawSnapshotSchema = rawSnapshotShapeSchema.superRefine(
  (snapshot, ctx) => {
    const fail = (message: string, path: (string | number)[]): void => {
      ctx.addIssue({ code: "custom", message, path });
    };
    const sameSet = (left: string[], right: string[]): boolean => {
      const leftSorted = [...new Set(left)].sort();
      const rightSorted = [...new Set(right)].sort();
      return (
        leftSorted.length === rightSorted.length &&
        leftSorted.every((value, index) => value === rightSorted[index])
      );
    };

    const collections = new Map<string, z.infer<typeof rawCollectionSchema>>();
    const windowOwners = new Map<number, string>();
    snapshot.collections.forEach((collection, index) => {
      if (collections.has(collection.key)) {
        fail(
          `Duplicate collection key '${collection.key}'.`,
          ["collections", index, "key"],
        );
      }
      collections.set(collection.key, collection);
      if (collection.windowIds.length === 0) {
        fail("A collection must own at least one browser window.", [
          "collections",
          index,
          "windowIds",
        ]);
      }
      const seenWindows = new Set<number>();
      collection.windowIds.forEach((windowId, windowIndex) => {
        if (seenWindows.has(windowId)) {
          fail(`Duplicate browser window ${windowId} in collection.`, [
            "collections",
            index,
            "windowIds",
            windowIndex,
          ]);
        }
        seenWindows.add(windowId);
        const owner = windowOwners.get(windowId);
        if (owner !== undefined && owner !== collection.key) {
          fail(
            `Browser window ${windowId} belongs to multiple collections.`,
            ["collections", index, "windowIds", windowIndex],
          );
        }
        windowOwners.set(windowId, collection.key);
      });
    });

    const unsupportedWindows = new Set<number>();
    snapshot.unsupportedWindows.forEach((window, index) => {
      if (unsupportedWindows.has(window.windowId)) {
        fail(`Duplicate unsupported browser window ${window.windowId}.`, [
          "unsupportedWindows",
          index,
          "windowId",
        ]);
      }
      unsupportedWindows.add(window.windowId);
      if (windowOwners.has(window.windowId)) {
        fail(
          `Browser window ${window.windowId} is both supported and unsupported.`,
          ["unsupportedWindows", index, "windowId"],
        );
      }
    });

    const spaces = new Map<string, z.infer<typeof rawSpaceSchema>>();
    snapshot.spaces.forEach((space, index) => {
      const key = `${space.collectionKey}\0${space.key}`;
      if (spaces.has(key)) {
        fail(`Duplicate Space key '${space.key}' in collection.`, [
          "spaces",
          index,
          "key",
        ]);
      }
      spaces.set(key, space);
      if (!collections.has(space.collectionKey)) {
        fail(`Space '${space.key}' references an unknown collection.`, [
          "spaces",
          index,
          "collectionKey",
        ]);
      }
    });

    const tabs = new Map<string, z.infer<typeof rawTabSchema>>();
    snapshot.tabs.forEach((tab, index) => {
      const key = `${tab.collectionKey}\0${tab.key}`;
      if (tabs.has(key)) {
        fail(`Duplicate tab key '${tab.key}' in collection.`, [
          "tabs",
          index,
          "key",
        ]);
      }
      tabs.set(key, tab);
      const collection = collections.get(tab.collectionKey);
      if (!collection) {
        fail(`Tab '${tab.key}' references an unknown collection.`, [
          "tabs",
          index,
          "collectionKey",
        ]);
      }
      const seenTargets = new Set<string>();
      tab.targets.forEach((target, targetIndex) => {
        const targetKey = `${target.windowId}\0${target.tabId}`;
        if (seenTargets.has(targetKey)) {
          fail(`Tab '${tab.key}' contains a duplicate browser target.`, [
            "tabs",
            index,
            "targets",
            targetIndex,
          ]);
        }
        seenTargets.add(targetKey);
        if (collection && !collection.windowIds.includes(target.windowId)) {
          fail(
            `Tab target window ${target.windowId} is not owned by its collection.`,
            ["tabs", index, "targets", targetIndex, "windowId"],
          );
        }
      });

      let space: z.infer<typeof rawSpaceSchema> | undefined;
      if (tab.spaceKey !== null) {
        space = spaces.get(`${tab.collectionKey}\0${tab.spaceKey}`);
        if (!space) {
          fail(`Tab '${tab.key}' references an unknown Space.`, [
            "tabs",
            index,
            "spaceKey",
          ]);
        }
      }
      if (tab.spaceKey === null && tab.spaceName !== null) {
        fail(`Space-less tab '${tab.key}' must not have a Space name.`, [
          "tabs",
          index,
          "spaceName",
        ]);
      }
      if (space && tab.spaceName !== space.name) {
        fail(`Tab '${tab.key}' has an inconsistent Space name.`, [
          "tabs",
          index,
          "spaceName",
        ]);
      }
      if (
        tab.groupKey !== null &&
        !snapshot.groups.some(
          group =>
            group.collectionKey === tab.collectionKey &&
            group.key === tab.groupKey,
        )
      ) {
        fail(`Tab '${tab.key}' references an unknown tab group.`, [
          "tabs",
          index,
          "groupKey",
        ]);
      }
    });

    const groups = new Map<string, z.infer<typeof rawGroupSchema>>();
    snapshot.groups.forEach((group, index) => {
      const key = `${group.collectionKey}\0${group.key}`;
      if (groups.has(key)) {
        fail(`Duplicate tab group key '${group.key}' in collection.`, [
          "groups",
          index,
          "key",
        ]);
      }
      groups.set(key, group);
      const collection = collections.get(group.collectionKey);
      if (!collection) {
        fail(`Tab group '${group.key}' references an unknown collection.`, [
          "groups",
          index,
          "collectionKey",
        ]);
      }
      if (collection && !collection.windowIds.includes(group.windowId)) {
        fail(`Tab group '${group.key}' has an unowned browser window.`, [
          "groups",
          index,
          "windowId",
        ]);
      }
      const space = spaces.get(`${group.collectionKey}\0${group.spaceKey}`);
      if (!space) {
        fail(`Tab group '${group.key}' references an unknown Space.`, [
          "groups",
          index,
          "spaceKey",
        ]);
      }
      const seenMembers = new Set<string>();
      group.tabKeys.forEach((tabKey, tabIndex) => {
        if (seenMembers.has(tabKey)) {
          fail(`Tab group '${group.key}' contains a duplicate member.`, [
            "groups",
            index,
            "tabKeys",
            tabIndex,
          ]);
        }
        seenMembers.add(tabKey);
        const tab = tabs.get(`${group.collectionKey}\0${tabKey}`);
        if (!tab) {
          fail(`Tab group '${group.key}' references an unknown tab.`, [
            "groups",
            index,
            "tabKeys",
            tabIndex,
          ]);
        } else if (tab.spaceKey !== group.spaceKey) {
          fail(`Tab '${tabKey}' is outside its tab group's Space.`, [
            "groups",
            index,
            "tabKeys",
            tabIndex,
          ]);
        }
      });
    });

    snapshot.groups.forEach((group, index) => {
      const reverseMembers = snapshot.tabs
        .filter(
          tab =>
            tab.collectionKey === group.collectionKey &&
            tab.groupKey === group.key,
        )
        .map(tab => tab.key);
      if (group.kind === "group") {
        if (!sameSet(reverseMembers, group.tabKeys)) {
          fail(
            `Ordinary tab group '${group.key}' membership is inconsistent with its member tabs.`,
            ["groups", index, "tabKeys"],
          );
        }
        return;
      }

      const folderMembers = new Set(group.tabKeys);
      const missingDirectMembers = snapshot.tabs
        .filter(
          tab =>
            tab.collectionKey === group.collectionKey &&
            tab.groupKey === group.key &&
            !folderMembers.has(tab.key),
        )
        .map(tab => tab.key);
      if (missingDirectMembers.length > 0) {
        fail(
          `Folder '${group.key}' omits direct member tabs.`,
          ["groups", index, "tabKeys"],
        );
        return;
      }
      for (const tabKey of group.tabKeys) {
        const tab = tabs.get(`${group.collectionKey}\0${tabKey}`);
        if (!tab || !tab.groupKey || tab.groupKey === group.key) {
          continue;
        }
        const childGroup = groups.get(
          `${group.collectionKey}\0${tab.groupKey}`,
        );
        if (
          !childGroup ||
          childGroup.spaceKey !== group.spaceKey ||
          childGroup.tabKeys.some(key => !folderMembers.has(key))
        ) {
          fail(
            `Folder '${group.key}' contains an inconsistent nested group '${tab.groupKey}'.`,
            ["groups", index, "tabKeys"],
          );
          break;
        }
      }
    });

    snapshot.tabs.forEach((tab, index) => {
      const splitKeys = tab.splitViewTabKeys;
      if ((tab.splitViewKey === null) !== (splitKeys.length === 0)) {
        fail(`Tab '${tab.key}' has inconsistent split-view metadata.`, [
          "tabs",
          index,
          "splitViewKey",
        ]);
      }
      if (new Set(splitKeys).size !== splitKeys.length) {
        fail(`Tab '${tab.key}' contains a duplicate split-view member.`, [
          "tabs",
          index,
          "splitViewTabKeys",
        ]);
      }
      if (splitKeys.length === 0) {
        return;
      }
      if (!splitKeys.includes(tab.key)) {
        fail(`Tab '${tab.key}' does not include itself in its split view.`, [
          "tabs",
          index,
          "splitViewTabKeys",
        ]);
      }
      const members = splitKeys
        .map(key => tabs.get(`${tab.collectionKey}\0${key}`))
        .filter(
          (member): member is z.infer<typeof rawTabSchema> =>
            member !== undefined,
        );
      if (members.length !== splitKeys.length) {
        fail(`Tab '${tab.key}' references an unknown split-view member.`, [
          "tabs",
          index,
          "splitViewTabKeys",
        ]);
        return;
      }
      for (const member of members) {
        if (
          member.splitViewKey !== tab.splitViewKey ||
          !sameSet(member.splitViewTabKeys, splitKeys) ||
          member.spaceKey !== tab.spaceKey ||
          member.groupKey !== tab.groupKey
        ) {
          fail(`Tab '${tab.key}' has an inconsistent split-view member.`, [
            "tabs",
            index,
            "splitViewTabKeys",
          ]);
          break;
        }
      }
    });
  },
);

export const mutationReportSchema = z
  .object({
    kind: z.enum([
      "create_space",
      "create_group",
      "update_group",
      "ungroup",
      "unpin",
      "move",
      "close",
    ]),
    succeeded: z.array(z.string()),
    failed: z.array(
      z
        .object({
          tabKey: z.string(),
          message: z.string(),
        })
        .strict(),
    ),
    unattempted: z.array(z.string()),
    createdResource: z
      .object({
        kind: z.enum(["space", "group"]),
        key: z.string(),
      })
      .strict()
      .optional(),
    verifiedSnapshot: rawSnapshotSchema,
  })
  .strict();

export const sessionIdSchema = z.string().min(8).max(160);
export const tabIdSchema = sessionIdSchema;
export const spaceIdSchema = sessionIdSchema;
export const groupIdSchema = sessionIdSchema;

export const groupColorSchema = z.enum([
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

export const emptyInputSchema = z.object({}).strict();

export const zenStatusSchema = emptyInputSchema;

export const listSpacesSchema = z
  .object({
    collectionId: sessionIdSchema.optional(),
  })
  .strict();

export const createSpaceSchema = z
  .object({
    collectionId: sessionIdSchema,
    name: z.string().trim().min(1).max(80),
    icon: z.string().trim().min(1).max(200).optional(),
    insertAfterSpaceId: spaceIdSchema.optional(),
  })
  .strict();

export const listTabsSchema = z
  .object({
    collectionId: sessionIdSchema.optional(),
    spaceId: spaceIdSchema.optional(),
    url: z.string().max(2_000).optional(),
    title: z.string().max(500).optional(),
    pinned: z.boolean().optional(),
    grouped: z.boolean().optional(),
    discarded: z.boolean().optional(),
    essential: z.boolean().optional(),
    placeholder: z.boolean().optional().default(false),
  })
  .strict();

export const listTabGroupsSchema = z
  .object({
    collectionId: sessionIdSchema.optional(),
    spaceId: spaceIdSchema.optional(),
  })
  .strict();

export const createTabGroupSchema = z
  .object({
    collectionId: sessionIdSchema,
    spaceId: spaceIdSchema,
    tabIds: z.array(tabIdSchema).min(1).max(500),
    title: z.string().trim().min(1).max(80),
    color: groupColorSchema.optional(),
  })
  .strict();

export const updateTabGroupSchema = z
  .object({
    groupId: groupIdSchema,
    title: z.string().trim().min(1).max(80).optional(),
    color: groupColorSchema.optional(),
    collapsed: z.boolean().optional(),
    addTabIds: z.array(tabIdSchema).max(500).optional(),
    removeTabIds: z.array(tabIdSchema).max(500).optional(),
  })
  .strict()
  .refine(
    value =>
      value.title !== undefined ||
      value.color !== undefined ||
      value.collapsed !== undefined ||
      (value.addTabIds?.length ?? 0) > 0 ||
      (value.removeTabIds?.length ?? 0) > 0,
    { message: "At least one group update is required" },
  )
  .refine(
    value =>
      !value.addTabIds ||
      !value.removeTabIds ||
      !value.addTabIds.some(id => value.removeTabIds?.includes(id)),
    { message: "A tab cannot be added and removed in the same update" },
  );

export const ungroupTabsSchema = z
  .object({
    tabIds: z.array(tabIdSchema).min(1).max(500),
  })
  .strict();

export const unpinTabsSchema = ungroupTabsSchema;

export const moveTabsSchema = z
  .object({
    collectionId: sessionIdSchema,
    tabIds: z.array(tabIdSchema).min(1).max(500),
    destinationSpaceId: spaceIdSchema,
    confirmationToken: z.string().min(20).optional(),
  })
  .strict();

export const closeTabsSchema = z
  .object({
    collectionId: sessionIdSchema,
    tabIds: z.array(tabIdSchema).min(1).max(500),
    confirmationToken: z.string().min(20).optional(),
  })
  .strict();
