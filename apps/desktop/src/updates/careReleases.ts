import type { DesktopRuntimeArch, DesktopUpdateReleaseNote } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const DEFAULT_CARE_UPDATE_REPOSITORY = "As-Care/t3code-care";

const CARE_VERSION_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-care\.(\d+))?$/u;
const MAX_CARE_RELEASE_NOTE_GROUPS = 4;
const MAX_CARE_RELEASE_NOTE_ITEMS = 8;
const MAX_CARE_RELEASE_NOTE_ITEM_LENGTH = 220;

export interface ParsedCareVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  /** 0 for a plain base release like `0.1.16`, positive for `-care.N` revisions. */
  readonly care: number;
  readonly isCare: boolean;
  readonly normalized: string;
}

export const GitHubReleaseAssetSchema = Schema.Struct({
  name: Schema.String,
  browser_download_url: Schema.String,
});
export type GitHubReleaseAsset = typeof GitHubReleaseAssetSchema.Type;

export const GitHubReleaseSchema = Schema.Struct({
  tag_name: Schema.String,
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  html_url: Schema.String,
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
  draft: Schema.optionalKey(Schema.Boolean),
  prerelease: Schema.optionalKey(Schema.Boolean),
  published_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
  assets: Schema.optionalKey(Schema.Array(GitHubReleaseAssetSchema)),
});
export type GitHubRelease = typeof GitHubReleaseSchema.Type;

export const GitHubReleasesResponseSchema = Schema.Array(GitHubReleaseSchema);

export function parseCareVersion(raw: string | null | undefined): ParsedCareVersion | null {
  const trimmed = raw?.trim() ?? "";
  const match = CARE_VERSION_PATTERN.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const hasCare = match[4] !== undefined;
  const care = hasCare ? Number(match[4]) : 0;
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch) ||
    !Number.isSafeInteger(care)
  ) {
    return null;
  }
  const normalized = hasCare
    ? `${major}.${minor}.${patch}-care.${care}`
    : `${major}.${minor}.${patch}`;
  return { major, minor, patch, care, isCare: hasCare, normalized };
}

export function normalizeCareVersion(raw: string): string {
  return parseCareVersion(raw)?.normalized ?? raw.trim().replace(/^v/u, "");
}

export function compareCareVersions(a: ParsedCareVersion, b: ParsedCareVersion): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  return a.care - b.care;
}

function isSafeHttpsUrl(raw: string | undefined): raw is string {
  if (!raw) return false;
  try {
    return new URL(raw).protocol === "https:";
  } catch {
    return false;
  }
}

export function pickPlatformInstallerUrl(
  assets: ReadonlyArray<GitHubReleaseAsset> | undefined,
  target: { readonly platform: NodeJS.Platform; readonly arch: DesktopRuntimeArch },
): string | undefined {
  if (!assets || assets.length === 0) return undefined;
  const suffix =
    target.platform === "darwin" && target.arch === "arm64"
      ? "-arm64.dmg"
      : target.platform === "win32" && target.arch === "x64"
        ? "-x64.exe"
        : null;
  if (!suffix) return undefined;
  const match = assets.find(
    (asset) =>
      asset.name.toLowerCase().endsWith(suffix) &&
      !asset.name.toLowerCase().endsWith(".sha256") &&
      isSafeHttpsUrl(asset.browser_download_url),
  );
  return match?.browser_download_url;
}

function truncateLine(line: string): string {
  if (line.length <= MAX_CARE_RELEASE_NOTE_ITEM_LENGTH) return line;
  return `${line.slice(0, MAX_CARE_RELEASE_NOTE_ITEM_LENGTH - 3).trimEnd()}...`;
}

function stripMarkdownLinks(line: string): string {
  return line.replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1");
}

function isCareBoilerplateLine(line: string): boolean {
  const plain = line.replace(/[*_`#]/gu, "").trim();
  if (!plain) return true;
  if (/^T3 Code \(Care\)\s+v?\d+\.\d+\.\d+/iu.test(plain)) return true;
  if (plain.includes("下载 macOS 安装包") && plain.includes("下载 Windows 安装包")) return true;
  if (/^从\s+v?\d+\.\d+\.\d+-care\.\d+\s+升级后/u.test(plain)) return true;
  return false;
}

export function parseCareReleaseNote(
  release: Pick<GitHubRelease, "body" | "published_at">,
  version: string,
): DesktopUpdateReleaseNote {
  const body = (release.body ?? "").replace(
    /<!--\s*care-build\s*-->[\s\S]*?<!--\s*\/care-build\s*-->/gu,
    "",
  );
  const items: string[] = [];
  let totalItems = 0;

  for (const rawLine of body.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed || /^#{1,6}\s+/u.test(trimmed)) continue;
    const isBullet = /^[-*]\s+/u.test(trimmed);
    if (!isBullet) continue;
    const cleaned = stripMarkdownLinks(trimmed.replace(/^[-*]\s+/u, ""))
      .replace(/`([^`]+)`/gu, "$1")
      .replace(/\s+/gu, " ")
      .trim();
    if (!cleaned || isCareBoilerplateLine(cleaned)) continue;
    totalItems += 1;
    if (items.length < MAX_CARE_RELEASE_NOTE_ITEMS) {
      items.push(truncateLine(cleaned));
    }
  }

  return {
    version,
    items,
    totalItems,
    ...(release.published_at ? { releasedAt: release.published_at } : {}),
  };
}

export interface SelectedCareUpdate {
  readonly version: string;
  readonly releaseUrl: string;
  readonly downloadUrl: string | undefined;
  readonly releaseNotes: ReadonlyArray<DesktopUpdateReleaseNote>;
  readonly omittedReleaseCount: number;
}

export function selectNewerCareUpdate(input: {
  readonly releases: ReadonlyArray<GitHubRelease>;
  readonly currentVersion: string;
  readonly platform: NodeJS.Platform;
  readonly arch: DesktopRuntimeArch;
}): SelectedCareUpdate | null {
  const current = parseCareVersion(input.currentVersion);
  if (!current) return null;

  const candidates = input.releases
    .filter((release) => release.draft !== true && isSafeHttpsUrl(release.html_url))
    .flatMap((release) => {
      const parsed = parseCareVersion(release.tag_name);
      if (!parsed || !parsed.isCare) return [];
      if (compareCareVersions(parsed, current) <= 0) return [];
      return [{ release, parsed }];
    })
    .toSorted((left, right) => compareCareVersions(right.parsed, left.parsed));

  const newest = candidates[0];
  if (!newest) return null;

  const shown = candidates.slice(0, MAX_CARE_RELEASE_NOTE_GROUPS);
  const releaseNotes = shown.map(({ release, parsed }) =>
    parseCareReleaseNote(release, parsed.normalized),
  );

  return {
    version: newest.parsed.normalized,
    releaseUrl: newest.release.html_url,
    downloadUrl: pickPlatformInstallerUrl(newest.release.assets, {
      platform: input.platform,
      arch: input.arch,
    }),
    releaseNotes,
    omittedReleaseCount: Math.max(0, candidates.length - shown.length),
  };
}
