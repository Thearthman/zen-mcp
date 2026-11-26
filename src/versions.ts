export interface ZenVersion {
  major: number;
  minor: number;
  patch: number;
  beta: boolean;
  suffix: string | null;
  raw: string;
}

export function parseZenVersion(raw: string): ZenVersion | null {
  const normalized = raw
    .trim()
    .replace(/(?:_\d+)?(?:\/.*)?$/, "")
    .trim();
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?([a-z]\d*)?$/i.exec(normalized);
  if (!match) {
    return null;
  }
  const suffix = match[4]?.toLocaleLowerCase() ?? null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3] ?? 0),
    beta: suffix?.startsWith("b") === true,
    suffix,
    raw: raw.trim(),
  };
}

export function isSupportedZenVersion(raw: string | null | undefined): boolean {
  if (!raw) {
    return false;
  }
  const version = parseZenVersion(raw);
  if (!version) {
    return false;
  }
  if (version.major !== 1) {
    return false;
  }
  if (version.minor === 24) {
    // Numeric 1.24 releases and beta 1.24b+ are newer than 1.24b.
    return !version.suffix?.startsWith("a");
  }
  return false;
}

export function versionWarning(raw: string | null | undefined): string | null {
  if (isSupportedZenVersion(raw)) {
    return null;
  }
  return `Zen ${raw ?? "(unknown)"} is outside the verified range >=1.24b <1.25.`;
}
