import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import type { BridgeClient } from "../src/bridge/client.js";
import { createMcpServer } from "../src/server.js";
import { ZenMcpService } from "../src/service.js";

const expectedTools = [
  "zen_status",
  "list_spaces",
  "create_space",
  "list_tabs",
  "list_tab_groups",
  "create_tab_group",
  "update_tab_group",
  "ungroup_tabs",
  "unpin_tabs",
  "move_tabs",
  "close_tabs",
] as const;

describe("MCP server", () => {
  it("advertises all tools with approval-policy annotations", async () => {
    const server = createMcpServer(
      new ZenMcpService({} as BridgeClient),
    );
    const client = new Client({ name: "zen-mcp-test", version: "1.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();

    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const tools = (await client.listTools()).tools;
      expect(tools.map(tool => tool.name).sort()).toEqual([...expectedTools].sort());

      const byName = new Map(tools.map(tool => [tool.name, tool]));
      expect(byName.get("list_tab_groups")?.description).toMatch(
        /ordinary tab groups and Zen folders.*distinct kinds.*separate counts/i,
      );
      expect(byName.get("create_tab_group")?.description).toMatch(
        /plain <tab-group>.*starts expanded.*never creates or enters a Zen folder.*Zen-folder members or pinned tabs/i,
      );
      expect(byName.get("update_tab_group")?.description).toMatch(
        /ordinary tab group.*Zen folders and pinned additions are rejected/i,
      );
      expect(byName.get("ungroup_tabs")?.description).toMatch(
        /ordinary tab groups.*Zen folders are rejected.*not ordinary tab groups/i,
      );
      expect(byName.get("unpin_tabs")?.description).toMatch(
        /pinned tabs.*preserving.*group membership.*Essential tabs.*Zen folders.*split views are rejected/i,
      );
      for (const name of [
        "zen_status",
        "list_spaces",
        "list_tabs",
        "list_tab_groups",
      ]) {
        expect(byName.get(name)?.annotations).toMatchObject({
          readOnlyHint: true,
          destructiveHint: false,
          openWorldHint: false,
        });
      }
      for (const name of [
        "create_space",
        "create_tab_group",
        "update_tab_group",
        "ungroup_tabs",
        "unpin_tabs",
        "move_tabs",
      ]) {
        expect(byName.get(name)?.annotations).toMatchObject({
          readOnlyHint: false,
          destructiveHint: false,
          openWorldHint: false,
        });
      }
      expect(byName.get("close_tabs")?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false,
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("renders list_tabs as a readable hierarchy while retaining structured data", async () => {
    const service = new ZenMcpService({} as BridgeClient);
    const data = {
      tabs: [
        {
          tabId: "tab_outline",
          title: "Nested child",
          url: "https://nested.test/",
        },
      ],
      outline: {
        collections: [
          {
            collectionId: "collection_outline",
            label: "Synced windows",
            synced: true,
            windowIds: [1],
            spaces: [
              {
                spaceId: "space_outline",
                name: "Study",
                icon: null,
                active: false,
                folders: [
                  {
                    kind: "folder",
                    groupId: "folder_outline",
                    title: "Planning",
                    color: "purple",
                    collapsed: false,
                    folders: [],
                    groups: [
                      {
                        kind: "group",
                        groupId: "group_outline",
                        title: "Nested work",
                        color: "green",
                        collapsed: false,
                        tabs: [
                          {
                            tabId: "tab_outline",
                            title: "Nested child",
                            url: "https://nested.test/",
                          },
                        ],
                      },
                    ],
                    tabs: [],
                  },
                ],
                groups: [],
                ungroupedTabs: [],
              },
            ],
            spaceLessTabs: [],
          },
        ],
      },
    };
    vi.spyOn(service, "listTabs").mockResolvedValue(data);
    const server = createMcpServer(service);
    const client = new Client({ name: "zen-mcp-test", version: "1.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();

    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const result = await client.callTool({
        name: "list_tabs",
        arguments: {},
      });
      const content = result.content as {
        type: string;
        text?: string;
      }[];
      const text = content.find(part => part.type === "text");
      expect(text?.type).toBe("text");
      expect(text?.text).toContain(
        "Folder: Planning [folder_outline] (purple)",
      );
      expect(text?.text).toContain("Group: Nested work [group_outline]");
      expect(result.structuredContent).toEqual(data);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
