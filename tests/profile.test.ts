import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveZenProfile } from "../src/profile.js";

describe("profile selection", () => {
  it("resolves profiles.ini names and rejects guesses", async () => {
    const root = await mkdtemp(join(tmpdir(), "zen-mcp-profiles-"));
    await mkdir(join(root, "default"));
    const ini = join(root, "profiles.ini");
    await writeFile(
      ini,
      "[Profile0]\nDefault=1\nIsRelative=1\nName=default\nPath=default\n",
    );
    expect(await resolveZenProfile("default", ini)).toBe(join(root, "default"));
    await expect(resolveZenProfile("missing", ini)).rejects.toThrow(/not found/);
  });
});
