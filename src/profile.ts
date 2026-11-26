import { access, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { expandHome } from "./util.js";

interface IniProfile {
  name: string;
  path: string;
  isRelative: boolean;
  isDefault: boolean;
}

function parseProfilesIni(contents: string): IniProfile[] {
  const profiles: IniProfile[] = [];
  let current: Record<string, string> | null = null;
  const flush = (): void => {
    if (current?.Path) {
      profiles.push({
        name: current.Name ?? "default",
        path: current.Path,
        isRelative: current.IsRelative !== "0",
        isDefault: current.Default === "1",
      });
    }
  };
  for (const line of contents.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^\[Profile\d+\]$/.test(trimmed)) {
      flush();
      current = {};
      continue;
    }
    if (!current || !trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) {
      continue;
    }
    const equals = trimmed.indexOf("=");
    if (equals > 0) {
      current[trimmed.slice(0, equals)] = trimmed.slice(equals + 1);
    }
  }
  flush();
  return profiles;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export function zenConfigRoot(): string {
  return process.env.ZEN_CONFIG_ROOT ?? join(homedir(), ".config", "zen");
}

export async function resolveZenProfile(
  selector: string,
  profilesIniPath = join(zenConfigRoot(), "profiles.ini"),
): Promise<string> {
  const expanded = expandHome(selector);
  const direct = isAbsolute(expanded) ? expanded : resolve(process.cwd(), expanded);
  if (await isDirectory(direct)) {
    return direct;
  }

  const profiles = parseProfilesIni(await readFile(profilesIniPath, "utf8"));
  const normalizedSelector = selector.toLocaleLowerCase();
  const profile =
    profiles.find(candidate => candidate.name.toLocaleLowerCase() === normalizedSelector) ??
    (normalizedSelector === "default"
      ? profiles.find(candidate => candidate.isDefault)
      : undefined) ??
    profiles.find(
      candidate =>
        (candidate.isRelative
          ? resolve(dirname(profilesIniPath), candidate.path)
          : resolve(candidate.path)
        ).toLocaleLowerCase() === normalizedSelector,
    );
  if (!profile) {
    throw new Error(
      `Zen profile '${selector}' was not found in ${profilesIniPath}. Pass an explicit profile path.`,
    );
  }
  const path = profile.isRelative
    ? resolve(dirname(profilesIniPath), profile.path)
    : resolve(profile.path);
  if (!(await isDirectory(path))) {
    throw new Error(`Zen profile directory does not exist: ${path}`);
  }
  return path;
}

export async function readProfileZenVersion(profilePath: string): Promise<string | null> {
  try {
    const compatibility = await readFile(join(profilePath, "compatibility.ini"), "utf8");
    const match = /^LastVersion=([^\s/]+)/m.exec(compatibility);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}
