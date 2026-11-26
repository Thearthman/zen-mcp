import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writePrivateFile } from "./util.js";

const EXTENSION_ID = "zen-mcp-bridge@local";
const STATE_FILE = ".zen-mcp-install.json";
const MANAGED_BEGIN = "// BEGIN zen-mcp managed preferences (do not edit)";
const MANAGED_END = "// END zen-mcp managed preferences";
const REQUIRED_PREFERENCES = [
  ["extensions.experiments.enabled", "true"],
  ["xpinstall.signatures.required", "false"],
  ["extensions.autoDisableScopes", "0"],
] as const;
const MANAGED_BLOCK = `${MANAGED_BEGIN}
user_pref("extensions.experiments.enabled", true);
user_pref("xpinstall.signatures.required", false);
user_pref("extensions.autoDisableScopes", 0);
${MANAGED_END}`;

interface InstallState {
  version: 1;
  extensionId: string;
  bridgeVersion: string;
  installedAt: string;
  userJs: {
    originalKind: "missing" | "file" | "symlink";
    linkTarget: string | null;
    backupPath: string | null;
    originalSha256: string | null;
    modifiedBySetup?: boolean;
  };
  xpiBackupPath: string | null;
  backupPath?: string | null;
}

export interface InstallResult {
  profilePath: string;
  extensionPath: string;
  userJsPath: string;
  backupPath: string | null;
  warnings: string[];
}

export interface UninstallResult {
  profilePath: string;
  warnings: string[];
}

function sha256(contents: Buffer | string): string {
  return createHash("sha256").update(contents).digest("hex");
}

function defaultBridgeXpi(): string {
  return fileURLToPath(new URL("../bridge/zen-mcp-bridge.xpi", import.meta.url));
}

async function pathKind(path: string): Promise<"missing" | "file" | "symlink"> {
  try {
    const stat = await lstat(path);
    return stat.isSymbolicLink() ? "symlink" : "file";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return "missing";
    }
    throw error;
  }
}

async function assertProfileNotLocked(profilePath: string): Promise<void> {
  const lockPath = join(profilePath, "lock");
  const kind = await pathKind(lockPath);
  if (kind === "missing") {
    return;
  }
  let target = "";
  if (kind === "symlink") {
    target = await readlink(lockPath);
  }
  const pidMatch = /\+(\d+)$/.exec(target);
  if (pidMatch?.[1]) {
    try {
      process.kill(Number(pidMatch[1]), 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") {
        return;
      }
    }
  }
  throw new Error(
    `Zen profile is locked (${lockPath}${target ? ` -> ${target}` : ""}). Close Zen before setup or uninstall.`,
  );
}

function stripManagedBlock(contents: string): string {
  const pattern =
    /(?:\r?\n)?\/\/ BEGIN zen-mcp managed preferences \(do not edit\)[\s\S]*?\/\/ END zen-mcp managed preferences(?:\r?\n)?/;
  return contents.replace(pattern, "");
}

function addManagedBlock(contents: string): string {
  const pattern =
    /\/\/ BEGIN zen-mcp managed preferences \(do not edit\)[\s\S]*?\/\/ END zen-mcp managed preferences/;
  if (pattern.test(contents)) {
    return contents.replace(pattern, MANAGED_BLOCK);
  }
  const separator = contents.length === 0 || contents.endsWith("\n") ? "" : "\n";
  return `${contents}${separator}${contents.length ? "\n" : ""}${MANAGED_BLOCK}\n`;
}

function hasRequiredPreferences(contents: string): boolean {
  return REQUIRED_PREFERENCES.every(([key, expected]) => {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = new RegExp(
      `user_pref\\s*\\(\\s*["']${escaped}["']\\s*,\\s*(true|false|[-\\d]+)\\s*\\)`,
    ).exec(contents);
    return match?.[1] === expected;
  });
}

function hasManagedBlock(contents: string): boolean {
  return contents.includes(MANAGED_BEGIN) && contents.includes(MANAGED_END);
}

async function readInstallState(profilePath: string): Promise<InstallState | null> {
  try {
    return JSON.parse(
      await readFile(join(profilePath, STATE_FILE), "utf8"),
    ) as InstallState;
  } catch {
    return null;
  }
}

async function createBackup(profilePath: string, xpiPath: string): Promise<{
  backupPath: string;
  userJs: InstallState["userJs"];
  xpiBackupPath: string | null;
}> {
  const timestamp = new Date().toISOString().replaceAll(":", "-");
  const backupPath = join(profilePath, "zen-mcp-backups", timestamp);
  await mkdir(backupPath, { recursive: true, mode: 0o700 });
  const userJsPath = join(profilePath, "user.js");
  const kind = await pathKind(userJsPath);
  let linkTarget: string | null = null;
  let originalContents: Buffer | null = null;
  if (kind === "symlink") {
    linkTarget = await readlink(userJsPath);
    originalContents = await readFile(userJsPath);
    await copyFile(userJsPath, join(backupPath, "user.js"));
  } else if (kind === "file") {
    originalContents = await readFile(userJsPath);
    await copyFile(userJsPath, join(backupPath, "user.js"));
  }
  const xpi = join(profilePath, "extensions", `${EXTENSION_ID}.xpi`);
  let xpiBackupPath: string | null = null;
  if ((await pathKind(xpi)) === "file") {
    xpiBackupPath = join(backupPath, "zen-mcp-bridge.xpi");
    await copyFile(xpi, xpiBackupPath);
  }
  const metadata = {
    extensionId: EXTENSION_ID,
    bridgeSource: xpiPath,
    userJs: {
      kind,
      linkTarget,
      sha256: originalContents ? sha256(originalContents) : null,
    },
    xpiBackupPath,
  };
  await writePrivateFile(
    join(backupPath, "metadata.json"),
    `${JSON.stringify(metadata, null, 2)}\n`,
  );
  return {
    backupPath,
    xpiBackupPath,
    userJs: {
      originalKind: kind,
      linkTarget,
      backupPath: kind === "missing" ? null : join(backupPath, "user.js"),
      originalSha256: originalContents ? sha256(originalContents) : null,
    },
  };
}

async function resolveBridgeXpi(explicitPath?: string): Promise<string> {
  if (explicitPath) {
    return resolve(explicitPath);
  }
  const fromEnvironment = process.env.ZEN_MCP_BRIDGE_XPI;
  if (fromEnvironment) {
    return resolve(fromEnvironment);
  }
  const candidates = [
    defaultBridgeXpi(),
    resolve("bridge", "zen-mcp-bridge.xpi"),
  ];
  for (const candidate of candidates) {
    try {
      if ((await lstat(candidate)).isFile()) {
        return candidate;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }
  throw new Error(
    `Bridge XPI was not found. Set ZEN_MCP_BRIDGE_XPI or checked ${candidates.join(", ")}.`,
  );
}

async function replaceWithRegularFile(path: string, contents: string): Promise<void> {
  await writePrivateFile(path, contents);
}

export async function installBridge(options: {
  profilePath: string;
  bridgeXpi?: string;
}): Promise<InstallResult> {
  const profilePath = resolve(options.profilePath);
  await assertProfileNotLocked(profilePath);
  const bridgeXpi = await resolveBridgeXpi(options.bridgeXpi);
  const xpiContents = await readFile(bridgeXpi);
  if (xpiContents.byteLength === 0) {
    throw new Error(`Bridge XPI is empty: ${bridgeXpi}`);
  }

  const existingState = await readInstallState(profilePath);
  let backup: Awaited<ReturnType<typeof createBackup>>;
  if (existingState) {
    backup = {
      backupPath:
        existingState.backupPath ??
        (existingState.userJs.backupPath
          ? dirname(existingState.userJs.backupPath)
          : ""),
      userJs: existingState.userJs,
      xpiBackupPath: existingState.xpiBackupPath,
    };
  } else {
    backup = await createBackup(profilePath, bridgeXpi);
  }

  const userJsPath = join(profilePath, "user.js");
  const currentUserJs =
    (await pathKind(userJsPath)) === "missing" ? "" : await readFile(userJsPath, "utf8");
  const unmanagedUserJs = stripManagedBlock(currentUserJs);
  const nextUserJs = hasRequiredPreferences(unmanagedUserJs)
    ? unmanagedUserJs
    : addManagedBlock(unmanagedUserJs);
  const shouldWriteUserJs = currentUserJs !== nextUserJs;
  const extensionDir = join(profilePath, "extensions");
  const extensionPath = join(extensionDir, `${EXTENSION_ID}.xpi`);
  const temporaryXpi = `${extensionPath}.${process.pid}.tmp`;
  await mkdir(extensionDir, { recursive: true });
  const previousXpi =
    (await pathKind(extensionPath)) === "missing"
      ? null
      : await readFile(extensionPath);
  let wroteUserJs = false;

  try {
    await copyFile(bridgeXpi, temporaryXpi);
    await chmod(temporaryXpi, 0o644);
    await rename(temporaryXpi, extensionPath);
    if (shouldWriteUserJs) {
      await replaceWithRegularFile(userJsPath, nextUserJs);
      wroteUserJs = true;
    }
  } catch (error) {
    await rm(temporaryXpi, { force: true });
    if (previousXpi) {
      await writeFile(extensionPath, previousXpi, { mode: 0o644 });
    } else {
      await rm(extensionPath, { force: true });
    }
    if (wroteUserJs) {
      await replaceWithRegularFile(userJsPath, currentUserJs);
    }
    throw error;
  }

  const state: InstallState = {
    version: 1,
    extensionId: EXTENSION_ID,
    bridgeVersion: "0.1.0",
    installedAt: new Date().toISOString(),
    userJs: {
      ...backup.userJs,
      modifiedBySetup: hasManagedBlock(nextUserJs),
    },
    xpiBackupPath: existingState?.xpiBackupPath ?? backup.xpiBackupPath,
    backupPath: backup.backupPath || null,
  };
  await writePrivateFile(
    join(profilePath, STATE_FILE),
    `${JSON.stringify(state, null, 2)}\n`,
  );

  return {
    profilePath,
    extensionPath,
    userJsPath,
    backupPath: backup.backupPath || null,
    warnings: [
      "Restart Zen completely so the experiment bridge and user.js preferences are loaded.",
      "The bridge is profile-local and only reads the loopback endpoint created by a running zen-mcp server.",
      ...(wroteUserJs
        ? []
        : [
            "Required bridge preferences were already declared, so user.js was left unchanged.",
          ]),
    ],
  };
}

export async function uninstallBridge(profilePathInput: string): Promise<UninstallResult> {
  const profilePath = resolve(profilePathInput);
  await assertProfileNotLocked(profilePath);
  const warnings: string[] = [];
  const state = await readInstallState(profilePath);
  const userJsPath = join(profilePath, "user.js");
  const extensionPath = join(profilePath, "extensions", `${EXTENSION_ID}.xpi`);

  let current = "";
  if ((await pathKind(userJsPath)) !== "missing") {
    current = await readFile(userJsPath, "utf8");
  }
  const userJsWasModified =
    hasManagedBlock(current) &&
    (state === null || (state.userJs.modifiedBySetup ?? true));
  if (userJsWasModified) {
    const stripped = stripManagedBlock(current);
    const original = state?.userJs.backupPath
      ? await readFile(state.userJs.backupPath, "utf8")
      : null;

    if (
      state?.userJs.originalKind === "symlink" &&
      state.userJs.linkTarget &&
      original !== null &&
      stripped === original
    ) {
      await rm(userJsPath, { force: true });
      await symlink(state.userJs.linkTarget, userJsPath);
    } else if (state?.userJs.originalKind === "symlink") {
      warnings.push(
        "user.js was edited after setup, so the original symlink was not restored; unrelated preferences were preserved.",
      );
      await replaceWithRegularFile(userJsPath, stripped);
    } else if (state?.userJs.originalKind === "missing" && stripped.trim() === "") {
      await rm(userJsPath, { force: true });
    } else if ((await pathKind(userJsPath)) !== "missing") {
      await replaceWithRegularFile(userJsPath, stripped);
    }
  }

  if (state?.xpiBackupPath) {
    try {
      const extensionDir = dirname(extensionPath);
      await mkdir(extensionDir, { recursive: true });
      const temporaryXpi = `${extensionPath}.${process.pid}.tmp`;
      await copyFile(state.xpiBackupPath, temporaryXpi);
      await rename(temporaryXpi, extensionPath);
      warnings.push("Restored the bridge XPI that existed before zen-mcp-setup.");
    } catch (error) {
      warnings.push(
        `Could not restore the previous bridge XPI from ${state.xpiBackupPath}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      await rm(extensionPath, { force: true });
    }
  } else {
    await rm(extensionPath, { force: true });
  }
  await rm(join(profilePath, STATE_FILE), { force: true });
  warnings.push("Restart Zen to unload the bridge extension.");
  return { profilePath, warnings };
}

export function bridgeBinaryPath(): string {
  return dirname(defaultBridgeXpi());
}

export function extensionFileName(): string {
  return basename(`${EXTENSION_ID}.xpi`);
}
