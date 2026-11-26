#!/usr/bin/env node

import { runDoctor } from "./doctor.js";

function usage(): string {
  return `Usage: zen-mcp-doctor [--profile <name-or-path>] [--no-live] [--json]

Checks the Zen version, profile, managed preferences, extension files, MCP
client configuration, bridge authentication, and Spaces availability.

Options:
  --profile <value>  Profile name or directory (defaults to Zen's default)
  --no-live          Skip the live bridge authentication check
  --json             Print machine-readable JSON
  --help             Show this help
`;
}

function parseArgs(args: string[]): {
  profile?: string;
  live: boolean;
  json: boolean;
  help: boolean;
} {
  let profile: string | undefined;
  let live = true;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--profile") {
      profile = args[++index];
    } else if (argument === "--no-live") {
      live = false;
    } else if (argument === "--json") {
      json = true;
    } else if (argument === "--help" || argument === "-h") {
      return { live, json, help: true };
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  return { ...(profile === undefined ? {} : { profile }), live, json, help: false };
}

async function main(): Promise<void> {
  let options: ReturnType<typeof parseArgs>;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n\n${usage()}`,
    );
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    process.stdout.write(usage());
    return;
  }
  const result = await runDoctor({
    ...(options.profile === undefined ? {} : { profile: options.profile }),
    live: options.live,
  });
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    for (const check of result.checks) {
      process.stdout.write(
        `${check.status.toUpperCase().padEnd(4)} ${check.name}: ${check.detail}\n`,
      );
    }
    process.stdout.write(result.ok ? "Doctor result: healthy\n" : "Doctor result: failed\n");
  }
  process.exitCode = result.ok ? 0 : 1;
}

main().catch(error => {
  process.stderr.write(
    `zen-mcp-doctor: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
