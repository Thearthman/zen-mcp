import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { installBridge, uninstallBridge } from "../src/installer.js";

describe("profile installer", () => {
  it("preserves a symlinked user.js and restores it on uninstall", async () => {
    const root = await mkdtemp(join(tmpdir(), "zen-mcp-installer-"));
    const profile = join(root, "profile");
    const store = join(root, "store");
    await Promise.all([mkdir(profile), mkdir(store)]);
    const target = join(store, "user.js");
    const unrelated = 'user_pref("browser.example", true);\n';
    await writeFile(target, unrelated);
    await symlink(target, join(profile, "user.js"));
    const xpi = join(root, "bridge.xpi");
    await writeFile(xpi, "test-xpi");

    const installed = await installBridge({ profilePath: profile, bridgeXpi: xpi });
    expect(installed.extensionPath).toContain("zen-mcp-bridge@local.xpi");
    expect((await lstat(join(profile, "user.js"))).isSymbolicLink()).toBe(false);
    const configured = await readFile(join(profile, "user.js"), "utf8");
    expect(configured).toContain("browser.example");
    expect(configured).toContain("extensions.experiments.enabled");
    await installBridge({ profilePath: profile, bridgeXpi: xpi });
    expect(
      (await readFile(join(profile, "user.js"), "utf8")).match(
        /BEGIN zen-mcp managed preferences/g,
      ),
    ).toHaveLength(1);

    await uninstallBridge(profile);
    expect((await lstat(join(profile, "user.js"))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(profile, "user.js"))).toBe(target);
    expect(await readFile(target, "utf8")).toBe(unrelated);
  });

  it("leaves Home Manager-declared preferences and symlinks untouched", async () => {
    const root = await mkdtemp(join(tmpdir(), "zen-mcp-installer-managed-"));
    const profile = join(root, "profile");
    const store = join(root, "store");
    await Promise.all([mkdir(profile), mkdir(store)]);
    const target = join(store, "user.js");
    const managed = [
      'user_pref("browser.example", true);',
      'user_pref("extensions.experiments.enabled", true);',
      'user_pref("xpinstall.signatures.required", false);',
      'user_pref("extensions.autoDisableScopes", 0);',
      "",
    ].join("\n");
    await writeFile(target, managed);
    await symlink(target, join(profile, "user.js"));
    const xpi = join(root, "bridge.xpi");
    await writeFile(xpi, "test-xpi");

    const installed = await installBridge({ profilePath: profile, bridgeXpi: xpi });
    expect(installed.warnings.join(" ")).toContain("user.js was left unchanged");
    expect((await lstat(join(profile, "user.js"))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(profile, "user.js"))).toBe(target);
    expect(await readFile(target, "utf8")).toBe(managed);

    await uninstallBridge(profile);
    expect((await lstat(join(profile, "user.js"))).isSymbolicLink()).toBe(true);
    expect(await readFile(target, "utf8")).toBe(managed);
  });

  it("backs up an existing bridge XPI and restores it on uninstall", async () => {
    const root = await mkdtemp(join(tmpdir(), "zen-mcp-existing-xpi-"));
    const profile = join(root, "profile");
    const extensions = join(profile, "extensions");
    await mkdir(extensions, { recursive: true });
    const extensionPath = join(extensions, "zen-mcp-bridge@local.xpi");
    const previousXpi = "previous bridge build";
    await writeFile(extensionPath, previousXpi);
    await writeFile(
      join(profile, "user.js"),
      'user_pref("browser.unrelated", true);\n',
    );
    const bridgeXpi = join(root, "bridge.xpi");
    await writeFile(bridgeXpi, "new bridge build");

    await installBridge({ profilePath: profile, bridgeXpi });
    expect(await readFile(extensionPath, "utf8")).toBe("new bridge build");

    await uninstallBridge(profile);
    expect(await readFile(extensionPath, "utf8")).toBe(previousXpi);
    expect(await readFile(join(profile, "user.js"), "utf8")).toBe(
      'user_pref("browser.unrelated", true);\n',
    );
    await rm(root, { recursive: true, force: true });
  });

  it("removes the managed bridge XPI when no prior XPI existed", async () => {
    const root = await mkdtemp(join(tmpdir(), "zen-mcp-new-xpi-"));
    const profile = join(root, "profile");
    await mkdir(profile);
    const bridgeXpi = join(root, "bridge.xpi");
    await writeFile(bridgeXpi, "managed bridge");

    const installed = await installBridge({ profilePath: profile, bridgeXpi });
    expect((await lstat(installed.extensionPath)).isFile()).toBe(true);
    await uninstallBridge(profile);
    await expect(lstat(installed.extensionPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await rm(root, { recursive: true, force: true });
  });

  it("refuses to prepare a locked profile", async () => {
    const root = await mkdtemp(join(tmpdir(), "zen-mcp-locked-"));
    await writeFile(join(root, "lock"), "");
    const xpi = join(root, "bridge.xpi");
    await writeFile(xpi, "test-xpi");
    await expect(
      installBridge({ profilePath: root, bridgeXpi: xpi }),
    ).rejects.toThrow(/locked/);
  });
});
