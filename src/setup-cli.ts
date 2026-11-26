#!/usr/bin/env node

import { installBridge, uninstallBridge } from "./installer.js";
import { resolveZenProfile } from "./profile.js";

interface Options {
  profile: string;
  uninstall: boolean;
  bridgeXpi?: string;
}

function usage(): string {
  return `Usage: zen-mcp-setup --profile <name-or-path> [options]

Installs the profile-local Zen MCP experiment bridge and managed user.js
preferences. Zen must be closed.

Options:
  --profile <value>  Required Zen profile name, "default", or directory
  --bridge <path>    Override the packaged bridge XPI (development only)
  --uninstall        Remove the managed bridge and preferences
  --help             Show this help
`;
}

function parseArgs(args: string[]): Options | null {
  let profile: string | undefined;
  let bridgeXpi: string | undefined;
  let uninstall = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--profile") {
      profile = args[++index];
    } else if (argument === "--bridge") {
      bridgeXpi = args[++index];
    } else if (argument === "--uninstall") {
      uninstall = true;
    } else if (argument === "--help" || argument === "-h") {
      return null;
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  if (!profile) {
    throw new Error("--profile is required. Refusing to guess a Zen profile.");
  }
  return {
    profile,
    uninstall,
    ...(bridgeXpi === undefined ? {} : { bridgeXpi }),
  };
}

async function main(): Promise<void> {
  let options: Options | null;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${usage()}`);
    process.exitCode = 2;
    return;
  }
  if (!options) {
    process.stdout.write(usage());
    return;
  }

  const profilePath = await resolveZenProfile(options.profile);
  if (options.uninstall) {
    const result = await uninstallBridge(profilePath);
    process.stdout.write(
      `Removed zen-mcp bridge management from ${result.profilePath}\n${result.warnings
        .map(warning => `Warning: ${warning}`)
        .join("\n")}\n`,
    );
    return;
  }

  const result = await installBridge({
    profilePath,
    ...(options.bridgeXpi === undefined ? {} : { bridgeXpi: options.bridgeXpi }),
  });
  process.stdout.write(
    `Installed zen-mcp bridge in ${result.profilePath}\n` +
      `Extension: ${result.extensionPath}\n` +
      `Preferences: ${result.userJsPath}\n` +
      (result.backupPath ? `Backup: ${result.backupPath}\n` : "") +
      result.warnings.map(warning => `Note: ${warning}`).join("\n") +
      "\n",
  );
}

main().catch(error => {
  process.stderr.write(
    `zen-mcp-setup: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
