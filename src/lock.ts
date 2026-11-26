import { readFile, rm, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ZenMcpError } from "./errors.js";
import { ensurePrivateDirectory, randomSecret, writePrivateFile } from "./util.js";

interface LockContents {
  pid: number;
  nonce: string;
  startedAt: string;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function readLock(path: string): Promise<LockContents | null> {
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as Partial<LockContents>;
    if (
      typeof value.pid !== "number" ||
      typeof value.nonce !== "string" ||
      typeof value.startedAt !== "string"
    ) {
      return null;
    }
    return value as LockContents;
  } catch {
    return null;
  }
}

export class ServerLock {
  readonly path: string;
  readonly nonce = randomSecret(18);
  private acquired = false;

  constructor(stateDir: string) {
    this.path = join(stateDir, "server.lock");
  }

  async acquire(): Promise<void> {
    await ensurePrivateDirectory(dirname(this.path));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const handle = await open(this.path, "wx", 0o600);
        try {
          const contents: LockContents = {
            pid: process.pid,
            nonce: this.nonce,
            startedAt: new Date().toISOString(),
          };
          await handle.writeFile(`${JSON.stringify(contents)}\n`, "utf8");
        } finally {
          await handle.close();
        }
        this.acquired = true;
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw error;
        }
        const existing = await readLock(this.path);
        if (existing && isProcessAlive(existing.pid)) {
          throw new ZenMcpError(
            "SERVER_ALREADY_RUNNING",
            `Another zen-mcp server is already running (pid ${existing.pid}).`,
            { pid: existing.pid, lockFile: this.path },
          );
        }
        await rm(this.path, { force: true });
      }
    }
    throw new ZenMcpError(
      "SERVER_ALREADY_RUNNING",
      "Could not acquire the zen-mcp server lock.",
      { lockFile: this.path },
    );
  }

  async release(): Promise<void> {
    if (!this.acquired) {
      return;
    }
    const existing = await readLock(this.path);
    if (existing?.nonce === this.nonce) {
      await rm(this.path, { force: true });
    }
    this.acquired = false;
  }
}

export async function writeLockMarker(path: string): Promise<void> {
  await writePrivateFile(
    path,
    `${JSON.stringify({ pid: process.pid, marker: randomSecret(8) })}\n`,
  );
}
