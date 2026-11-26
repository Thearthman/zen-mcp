import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const bridgeDir = join(import.meta.dirname, "..", "bridge");

describe("experiment bridge packaging", () => {
  it("uses a browser-scoped fallback for tabs without a synchronized DOM ID", async () => {
    const api = await readFile(join(bridgeDir, "api.js"), "utf8");
    expect(api).toContain('const id = String(tab.id || "");');
    expect(api).toContain("return `local:${ownerWindowId}:${browserId}`;");
  });

  it("allows the structured mutation payload through Zen's API schema", async () => {
    const namespaces = JSON.parse(
      await readFile(join(bridgeDir, "schema.json"), "utf8"),
    ) as Array<{
      namespace: string;
      functions: Array<{
        name: string;
        parameters: Array<{
          name: string;
          type: string;
          additionalProperties?: { type: string };
        }>;
      }>;
    }>;
    const mutate = namespaces[0]?.functions.find(
      definition => definition.name === "mutate",
    );
    expect(mutate?.parameters).toContainEqual({
      name: "operation",
      type: "object",
      additionalProperties: { type: "any" },
    });
  });
});
