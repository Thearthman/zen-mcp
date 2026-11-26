import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { errorPayload } from "./errors.js";
import { formatTabOutline } from "./outline.js";
import {
  closeTabsSchema,
  createSpaceSchema,
  createTabGroupSchema,
  listSpacesSchema,
  listTabGroupsSchema,
  listTabsSchema,
  moveTabsSchema,
  ungroupTabsSchema,
  unpinTabsSchema,
  updateTabGroupSchema,
  zenStatusSchema,
} from "./schemas.js";
import type { ZenMcpService } from "./service.js";

const readOnly: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const additive: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

const reorganizing: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

const destructive: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};

function success(
  data: Record<string, unknown>,
  text = JSON.stringify(data, null, 2),
): CallToolResult {
  return {
    content: [{ type: "text", text }],
    structuredContent: data,
  };
}

function failure(error: unknown): CallToolResult {
  const payload = errorPayload(error);
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

async function handled(
  action: () => Promise<Record<string, unknown>>,
  formatText?: (data: Record<string, unknown>) => string,
): Promise<CallToolResult> {
  try {
    const data = await action();
    return success(data, formatText?.(data));
  } catch (error) {
    return failure(error);
  }
}

export function createMcpServer(service: ZenMcpService): McpServer {
  const server = new McpServer(
    { name: "zen-mcp", version: "0.1.0" },
    {
      instructions:
        "Use the discovery tools first. IDs are scoped to one Zen/bridge session and expire after restart or reconnect. Ordinary tab groups and Zen folders are distinct kinds; create_tab_group, update_tab_group, and ungroup_tabs operate only on ordinary tab groups. unpin_tabs removes a pinned tab from pinned sections without changing its group membership. move_tabs and close_tabs return an exact preview that must be confirmed with its one-use token.",
    },
  );

  server.registerTool(
    "zen_status",
    {
      title: "Zen browser status",
      description:
        "Report bridge connectivity, Zen and bridge versions, profile, logical collections, Space availability, and unsupported windows.",
      inputSchema: zenStatusSchema,
      annotations: readOnly,
    },
    async () => handled(() => service.status()),
  );

  server.registerTool(
    "list_spaces",
    {
      title: "List Zen Spaces",
      description:
        "List Spaces with session-scoped IDs, names, icons, order, and active state.",
      inputSchema: listSpacesSchema,
      annotations: readOnly,
    },
    async input => handled(() => service.listSpaces(input)),
  );

  server.registerTool(
    "create_space",
    {
      title: "Create a Zen Space",
      description:
        "Create a Space without switching the active Space. Optionally insert after an existing Space.",
      inputSchema: createSpaceSchema,
      annotations: additive,
    },
    async input => handled(() => service.createSpace(input)),
  );

  server.registerTool(
    "list_tabs",
    {
      title: "List logical Zen tabs",
      description:
        "List deduplicated tabs across active, inactive, and unsynced collections with optional filters. Returns the flat tabs compatibility array, a collection-to-Space-to-folder/group outline, and a readable text tree.",
      inputSchema: listTabsSchema,
      annotations: readOnly,
    },
    async input =>
      handled(
        () => service.listTabs(input),
        data => formatTabOutline(data.outline as Parameters<typeof formatTabOutline>[0]),
      ),
  );

  server.registerTool(
    "list_tab_groups",
    {
      title: "List tab groups and Zen folders",
      description:
        "List ordinary tab groups and Zen folders as distinct kinds by collection and Space, with members, title, color, collapsed state, and separate counts.",
      inputSchema: listTabGroupsSchema,
      annotations: readOnly,
    },
    async input => handled(() => service.listTabGroups(input)),
  );

  server.registerTool(
    "create_tab_group",
    {
      title: "Create an ordinary tab group",
      description:
        "Create a plain <tab-group> that starts expanded from explicitly selected unpinned tabs in one collection and Space. This never creates or enters a Zen folder and rejects Zen-folder members or pinned tabs, since Zen hides ordinary groups containing pins while pinned tabs are collapsed. Split views are expanded automatically.",
      inputSchema: createTabGroupSchema,
      annotations: additive,
    },
    async input => handled(() => service.createTabGroup(input)),
  );

  server.registerTool(
    "update_tab_group",
    {
      title: "Update an ordinary tab group",
      description:
        "Rename, recolor, collapse, add unpinned tabs to, or remove tabs from one ordinary tab group. Zen folders and pinned additions are rejected because they are not valid ordinary-group members.",
      inputSchema: updateTabGroupSchema,
      annotations: reorganizing,
    },
    async input => handled(() => service.updateTabGroup(input)),
  );

  server.registerTool(
    "ungroup_tabs",
    {
      title: "Ungroup tabs from an ordinary group",
      description:
        "Remove explicitly selected tabs from ordinary tab groups without closing them. Tabs in Zen folders are rejected because Zen folders are not ordinary tab groups.",
      inputSchema: ungroupTabsSchema,
      annotations: reorganizing,
    },
    async input => handled(() => service.ungroupTabs(input)),
  );

  server.registerTool(
    "unpin_tabs",
    {
      title: "Unpin tabs without regrouping them",
      description:
        "Remove explicitly selected pinned tabs from pinned sections while preserving their existing Space and ordinary-group membership. Essential tabs, tabs inside Zen folders, and split views are rejected before mutation.",
      inputSchema: unpinTabsSchema,
      annotations: reorganizing,
    },
    async input => handled(() => service.unpinTabs(input)),
  );

  server.registerTool(
    "move_tabs",
    {
      title: "Move tabs to a Space",
      description:
        "Preview or confirm moving explicit tabs between Spaces in one collection. The first call returns a 120-second one-use token and exact affected-tab list.",
      inputSchema: moveTabsSchema,
      annotations: reorganizing,
    },
    async input => handled(() => service.moveTabs(input)),
  );

  server.registerTool(
    "close_tabs",
    {
      title: "Close tabs",
      description:
        "Preview or confirm closing explicit tabs across Spaces in one collection. The first call returns a 120-second one-use token and exact affected-tab list.",
      inputSchema: closeTabsSchema,
      annotations: destructive,
    },
    async input => handled(() => service.closeTabs(input)),
  );

  return server;
}
