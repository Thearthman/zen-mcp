/* global console */

import { readFile, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { zipSync, strToU8 } from "fflate";

const root = resolve(import.meta.dirname, "..");
const bridgeDir = join(root, "bridge");
const files = ["manifest.json", "schema.json", "background.js", "api.js"];
const archive = {};

for (const file of files) {
  archive[file] = [strToU8(await readFile(join(bridgeDir, file), "utf8")), { level: 9 }];
}

const output = zipSync(archive, { mtime: new Date("1980-01-01T00:00:00Z") });
await mkdir(bridgeDir, { recursive: true });
await writeFile(join(bridgeDir, "zen-mcp-bridge.xpi"), output);
console.log(`Built bridge/zen-mcp-bridge.xpi (${output.byteLength} bytes)`);
