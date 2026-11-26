#!/usr/bin/env node

/* global console, process */

import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = resolve(import.meta.dirname, "..");
const serverEntry = join(root, "dist", "cli.js");

function usage() {
  return `Usage: npm run smoke:live -- --profile <absolute-path> --state-root <absolute-path>

Runs a non-destructive ordinary-tab-group smoke test against one isolated Zen
profile. The profile and state root are both required so the test cannot
accidentally attach to the default Zen profile.
`;
}

function parseArgs(args) {
  let profile = null;
  let stateRoot = null;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--profile") {
      profile = args[++index];
    } else if (argument === "--state-root") {
      stateRoot = args[++index];
    } else if (argument === "--help" || argument === "-h") {
      return { help: true };
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  if (!profile || !stateRoot) {
    throw new Error("--profile and --state-root are required.");
  }
  return {
    help: false,
    profile: resolve(profile),
    stateRoot: resolve(stateRoot),
  };
}

function sharedWindow(left, right) {
  return left.windowIds.some(windowId => right.windowIds.includes(windowId));
}

function findPair(tabs) {
  for (let left = 0; left < tabs.length; left += 1) {
    for (let right = left + 1; right < tabs.length; right += 1) {
      if (sharedWindow(tabs[left], tabs[right])) {
        return [tabs[left], tabs[right]];
      }
    }
  }
  return null;
}

async function run(options) {
  const defaultStateHome =
    process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state");
  if (options.stateRoot === resolve(defaultStateHome)) {
    throw new Error(
      "Refusing to use the default XDG_STATE_HOME. Pass an isolated --state-root.",
    );
  }

  const expectedProfile = await realpath(options.profile);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    env: {
      ...process.env,
      XDG_STATE_HOME: options.stateRoot,
      ZEN_MCP_STATE_DIR: join(options.stateRoot, "zen-mcp"),
    },
    stderr: "pipe",
  });
  transport.stderr?.on("data", chunk => process.stderr.write(`[zen-mcp] ${chunk}`));

  const client = new Client({
    name: "zen-mcp-live-smoke",
    version: "1.0.0",
  });
  let connected = false;
  let createdGroup = null;
  let selectedTabIds = [];
  let collectionId = null;
  let spaceId = null;
  let baselineGroupCount = 0;
  let baselineFolderCount = 0;

  const callResult = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) {
      throw new Error(
        `${name} failed: ${JSON.stringify(result.structuredContent)}`,
      );
    }
    return result;
  };
  const call = async (name, args = {}) =>
    (await callResult(name, args)).structuredContent;

  try {
    await client.connect(transport);
    connected = true;

    let status;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      status = await call("zen_status");
      if (status.bridgeConnected) {
        break;
      }
      await delay(500);
    }
    assert.equal(
      status?.bridgeConnected,
      true,
      "The isolated Zen bridge did not connect.",
    );
    assert.equal(
      await realpath(status.profilePath),
      expectedProfile,
      "The bridge connected to a different Zen profile.",
    );
    assert.equal(status.supportedZenVersion, true);

    let pair = null;
    for (const collection of status.collections) {
      const spaces = (
        await call("list_spaces", {
          collectionId: collection.collectionId,
        })
      ).spaces;
      for (const space of spaces) {
        const tabListing = await callResult("list_tabs", {
          collectionId: collection.collectionId,
          spaceId: space.spaceId,
          grouped: false,
          essential: false,
        });
        const structuredTabs = tabListing.structuredContent;
        const outline = structuredTabs?.outline;
        const textContent = tabListing.content.find(
          item => item.type === "text",
        );
        assert.ok(
          Array.isArray(structuredTabs?.tabs),
          "list_tabs did not retain the flat tabs array.",
        );
        assert.ok(
          Array.isArray(outline?.collections),
          "list_tabs did not return a hierarchical outline.",
        );
        assert.ok(
          typeof textContent?.text === "string" &&
            textContent.text.includes(`Space: ${space.name}`),
          "list_tabs text response did not render the Space hierarchy.",
        );
        const looseTabs = structuredTabs.tabs;
        pair = findPair(looseTabs);
        if (pair) {
          collectionId = collection.collectionId;
          spaceId = space.spaceId;
          break;
        }
      }
      if (pair) {
        break;
      }
    }
    assert.ok(
      pair,
      "Open at least two non-essential loose tabs in the same Space and window.",
    );
    selectedTabIds = pair.map(tab => tab.tabId);

    const baseline = await call("list_tab_groups", {
      collectionId,
      spaceId,
    });
    baselineGroupCount = baseline.groupCount;
    baselineFolderCount = baseline.folderCount;

    const result = await call("create_tab_group", {
      collectionId,
      spaceId,
      tabIds: selectedTabIds,
      title: `zen-mcp live smoke ${new Date().toISOString()}`,
      color: "blue",
    });
    createdGroup = result.group;
    assert.equal(result.status, "applied");
    assert.equal(createdGroup.kind, "group");
    assert.equal(createdGroup.collapsed, false);
    assert.deepEqual(
      [...createdGroup.memberTabIds].sort(),
      [...selectedTabIds].sort(),
    );

    const afterCreate = await call("list_tab_groups", {
      collectionId,
      spaceId,
    });
    assert.equal(afterCreate.groupCount, baselineGroupCount + 1);
    assert.equal(afterCreate.folderCount, baselineFolderCount);
    assert.ok(
      afterCreate.groups.some(
        group =>
          group.groupId === createdGroup.groupId &&
          group.kind === "group" &&
          group.collapsed === false,
      ),
    );

    const looseAfterCreate = (
      await call("list_tabs", {
        collectionId,
        spaceId,
        grouped: false,
        essential: false,
      })
    ).tabs;
    assert.ok(
      looseAfterCreate.every(tab => !selectedTabIds.includes(tab.tabId)),
      "Grouped tabs still appeared in the loose-tab listing.",
    );

    const updated = await call("update_tab_group", {
      groupId: createdGroup.groupId,
      title: "zen-mcp live smoke renamed",
      color: "green",
      collapsed: true,
    });
    assert.equal(updated.group.kind, "group");
    assert.equal(updated.group.title, "zen-mcp live smoke renamed");
    assert.equal(updated.group.color, "green");
    assert.equal(updated.group.collapsed, true);

    const expanded = await call("update_tab_group", {
      groupId: createdGroup.groupId,
      collapsed: false,
    });
    assert.equal(expanded.group.collapsed, false);

    const removedTabId = selectedTabIds[1];
    const removal = await call("update_tab_group", {
      groupId: createdGroup.groupId,
      removeTabIds: [removedTabId],
    });
    assert.equal(removal.status, "applied");
    assert.deepEqual(removal.group.memberTabIds, [selectedTabIds[0]]);

    const restored = await call("update_tab_group", {
      groupId: createdGroup.groupId,
      addTabIds: [removedTabId],
    });
    assert.equal(restored.status, "applied");
    assert.deepEqual(
      [...restored.group.memberTabIds].sort(),
      [...selectedTabIds].sort(),
    );

    await call("ungroup_tabs", { tabIds: selectedTabIds });
    createdGroup = null;

    const afterUngroup = await call("list_tab_groups", {
      collectionId,
      spaceId,
    });
    assert.equal(afterUngroup.groupCount, baselineGroupCount);
    assert.equal(afterUngroup.folderCount, baselineFolderCount);

    console.log(
      JSON.stringify(
        {
          status: "passed",
          profilePath: status.profilePath,
          zenVersion: status.zenVersion,
          bridgeVersion: status.bridgeVersion,
          groupCountBefore: baselineGroupCount,
          folderCountBefore: baselineFolderCount,
          testedTabCount: selectedTabIds.length,
        },
        null,
        2,
      ),
    );
  } finally {
    if (connected && createdGroup) {
      try {
        const groups = await call("list_tab_groups", {
          collectionId,
          spaceId,
        });
        if (groups.groups.some(group => group.groupId === createdGroup.groupId)) {
          await call("ungroup_tabs", { tabIds: selectedTabIds });
        }
      } catch (error) {
        process.stderr.write(
          `[zen-mcp] Cleanup failed: ${
            error instanceof Error ? error.message : String(error)
          }\n`,
        );
      }
    }
    if (connected) {
      await client.close();
    }
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(usage());
    return;
  }
  await run(options);
}

main().catch(error => {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n\n${usage()}`,
  );
  process.exitCode = 1;
});
