import { access, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { BridgeClient } from "./bridge/client.js";
import { readProfileZenVersion, resolveZenProfile } from "./profile.js";
import { defaultStateDir } from "./util.js";
import { isSupportedZenVersion, versionWarning } from "./versions.js";

export type CheckStatus = "pass" | "warn" | "fail";

export interface DoctorCheck {
  name: string;
  status: CheckStatus;
  detail: string;
}

export interface DoctorResult {
  ok: boolean;
  profilePath: string | null;
  checks: DoctorCheck[];
}

const PREFERENCES = [
  ["extensions.experiments.enabled", "true"],
  ["xpinstall.signatures.required", "false"],
  ["extensions.autoDisableScopes", "0"],
] as const;

function preferenceValue(contents: string, key: string): string | null {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(
    `user_pref\\s*\\(\\s*["']${escaped}["']\\s*,\\s*(true|false|[-\\d]+)\\s*\\)`,
  ).exec(contents);
  return match?.[1] ?? null;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function detectMcpConfiguration(): Promise<{
  configured: boolean;
  files: string[];
}> {
  const codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");
  const candidates = [
    join(codexHome, "config.toml"),
    join(homedir(), ".claude.json"),
    join(homedir(), ".config", "Claude", "claude_desktop_config.json"),
    join(homedir(), ".config", "claude", "claude_desktop_config.json"),
    join(homedir(), ".config", "mcp.json"),
  ];
  const files: string[] = [];
  for (const candidate of candidates) {
    try {
      if ((await readFile(candidate, "utf8")).includes("zen-mcp")) {
        files.push(candidate);
      }
    } catch {
      // Missing or unreadable client configuration is reported as not configured.
    }
  }
  return { configured: files.length > 0, files };
}

async function waitForBridge(
  bridge: BridgeClient,
  timeoutMs: number,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for the bridge.`));
    }, timeoutMs);
    bridge.setSessionListener(() => {
      if (bridge.currentSession) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  if (bridge.currentSession) {
    return;
  }
}

export async function runDoctor(options: {
  profile?: string;
  live?: boolean;
  timeoutMs?: number;
} = {}): Promise<DoctorResult> {
  const checks: DoctorCheck[] = [];
  let profilePath: string | null = null;
  try {
    profilePath = await resolveZenProfile(options.profile ?? "default");
    checks.push({
      name: "profile",
      status: "pass",
      detail: profilePath,
    });
  } catch (error) {
    checks.push({
      name: "profile",
      status: "fail",
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  let profileVersion: string | null = null;
  if (profilePath) {
    profileVersion = await readProfileZenVersion(profilePath);
    if (!profileVersion) {
      checks.push({
        name: "zen-version",
        status: "warn",
        detail: "Version is not recorded yet in the profile compatibility.ini.",
      });
    } else if (isSupportedZenVersion(profileVersion)) {
      checks.push({
        name: "zen-version",
        status: "pass",
        detail: `${profileVersion} is in the verified >=1.24b <1.25 range.`,
      });
    } else {
      checks.push({
        name: "zen-version",
        status: "warn",
        detail: versionWarning(profileVersion) ?? `Unverified Zen ${profileVersion}.`,
      });
    }

    try {
      const userJs = await readFile(join(profilePath, "user.js"), "utf8");
      for (const [key, expected] of PREFERENCES) {
        const actual = preferenceValue(userJs, key);
        checks.push({
          name: `preference:${key}`,
          status: actual === expected ? "pass" : "fail",
          detail:
            actual === expected
              ? `${key}=${expected}`
              : `Expected ${expected}, found ${actual ?? "unset"}. Run zen-mcp-setup.`,
        });
      }
    } catch {
      checks.push({
        name: "preferences",
        status: "fail",
        detail: "user.js is missing or unreadable. Run zen-mcp-setup.",
      });
    }

    const extensionPath = join(
      profilePath,
      "extensions",
      "zen-mcp-bridge@local.xpi",
    );
    if (await exists(extensionPath)) {
      const extensionStat = await stat(extensionPath);
      checks.push({
        name: "extension",
        status: extensionStat.size > 0 ? "pass" : "fail",
        detail:
          extensionStat.size > 0
            ? `${extensionPath} (${extensionStat.size} bytes)`
            : `${extensionPath} is empty.`,
      });
    } else {
      checks.push({
        name: "extension",
        status: "fail",
        detail: `Bridge XPI is not installed at ${extensionPath}.`,
      });
    }
  }

  const mcpConfiguration = await detectMcpConfiguration();
  checks.push({
    name: "mcp-configuration",
    status: mcpConfiguration.configured ? "pass" : "warn",
    detail: mcpConfiguration.configured
      ? `Found zen-mcp in ${mcpConfiguration.files.join(", ")}`
      : "No zen-mcp entry found in common Codex/Claude MCP configuration files.",
  });

  if (options.live !== false) {
    let bridge: BridgeClient | null = null;
    try {
      bridge = new BridgeClient(defaultStateDir());
      await bridge.start();
      await waitForBridge(bridge, options.timeoutMs ?? 12_000);
      const snapshot = await bridge.snapshot();
      checks.push({
        name: "bridge-authentication",
        status: "pass",
        detail: `Authenticated as ${snapshot.bridgeVersion} from ${snapshot.profilePath}.`,
      });
      checks.push({
        name: "spaces",
        status:
          snapshot.collections.length > 0 && snapshot.spaces.length > 0
            ? "pass"
            : "fail",
        detail: `${snapshot.collections.length} collection(s), ${snapshot.spaces.length} Space(s), ${snapshot.tabs.length} tab(s).`,
      });
      if (!isSupportedZenVersion(snapshot.zenVersion)) {
        checks.push({
          name: "live-zen-version",
          status: "warn",
          detail: versionWarning(snapshot.zenVersion) ?? snapshot.zenVersion,
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const lockConflict = message.includes("Another zen-mcp server is already running");
      checks.push({
        name: "bridge-authentication",
        status: lockConflict ? "warn" : "fail",
        detail: lockConflict
          ? "A running zen-mcp server owns the bridge connection; live authentication was not retested."
          : message,
      });
    } finally {
      await bridge?.stop();
    }
  } else {
    checks.push({
      name: "bridge-authentication",
      status: "warn",
      detail: "Live bridge authentication was disabled with --no-live.",
    });
  }

  return {
    ok: !checks.some(check => check.status === "fail"),
    profilePath,
    checks,
  };
}
