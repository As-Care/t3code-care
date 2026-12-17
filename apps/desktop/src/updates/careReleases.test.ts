import { describe, expect, it } from "vite-plus/test";

import {
  compareCareVersions,
  parseCareReleaseNote,
  parseCareVersion,
  pickPlatformInstallerUrl,
  selectNewerCareUpdate,
  type GitHubRelease,
} from "./careReleases.ts";

describe("careReleases", () => {
  it("parses and compares Care revision tags numerically across care and base versions", () => {
    const base = parseCareVersion("0.1.16")!;
    const care4 = parseCareVersion("v0.1.16-care.4")!;
    const care10 = parseCareVersion("0.1.16-care.10")!;
    const nextMinor = parseCareVersion("v0.1.17-care.1")!;

    expect(parseCareVersion("nightly-123")).toBeNull();
    expect(care4.normalized).toBe("0.1.16-care.4");
    expect(compareCareVersions(care4, base)).toBeGreaterThan(0);
    expect(compareCareVersions(care10, care4)).toBeGreaterThan(0);
    expect(compareCareVersions(nextMinor, care10)).toBeGreaterThan(0);
  });

  it("picks the matching installer asset for macOS arm64 and Windows x64 while ignoring sha256 sidecars", () => {
    const assets = [
      {
        name: "T3-Code-Care-0.1.16-care.5-arm64.dmg.sha256",
        browser_download_url:
          "https://github.com/As-Care/t3code-care/releases/download/v0.1.16-care.5/T3-Code-Care-0.1.16-care.5-arm64.dmg.sha256",
      },
      {
        name: "T3-Code-Care-0.1.16-care.5-arm64.dmg",
        browser_download_url:
          "https://github.com/As-Care/t3code-care/releases/download/v0.1.16-care.5/T3-Code-Care-0.1.16-care.5-arm64.dmg",
      },
      {
        name: "T3-Code-Care-0.1.16-care.5-x64.exe",
        browser_download_url:
          "https://github.com/As-Care/t3code-care/releases/download/v0.1.16-care.5/T3-Code-Care-0.1.16-care.5-x64.exe",
      },
    ];

    expect(pickPlatformInstallerUrl(assets, { platform: "darwin", arch: "arm64" })).toBe(
      assets[1]!.browser_download_url,
    );
    expect(pickPlatformInstallerUrl(assets, { platform: "win32", arch: "x64" })).toBe(
      assets[2]!.browser_download_url,
    );
    expect(pickPlatformInstallerUrl(assets, { platform: "linux", arch: "x64" })).toBeUndefined();
  });

  it("strips care-build metadata and extracts concise bullet release notes", () => {
    const note = parseCareReleaseNote(
      {
        published_at: "2026-12-17T09:20:00Z",
        body: [
          "# T3 Code (Care) v0.1.16-care.5",
          "",
          "## 输入框优化",
          "- **自动检查更新**：支持定时检测新版本并一键跳转发布页。",
          "- 修复 [链接说明](https://example.com) 的展示细节。",
          "",
          "<!-- care-build -->",
          "### Care 桌面安装包",
          "- `abc123  T3-Code-Care-0.1.16-care.5-arm64.dmg`",
          "<!-- /care-build -->",
        ].join("\n"),
      },
      "0.1.16-care.5",
    );

    expect(note.version).toBe("0.1.16-care.5");
    expect(note.releasedAt).toBe("2026-12-17T09:20:00Z");
    expect(note.items).toEqual([
      "**自动检查更新**：支持定时检测新版本并一键跳转发布页。",
      "修复 链接说明 的展示细节。",
    ]);
  });

  it("selects only non-draft newer Care releases sorted newest first", () => {
    const releases: ReadonlyArray<GitHubRelease> = [
      {
        tag_name: "v0.1.16-care.4",
        html_url: "https://github.com/As-Care/t3code-care/releases/tag/v0.1.16-care.4",
        draft: false,
        body: "- Current release",
      },
      {
        tag_name: "v0.1.16-care.6",
        html_url: "https://github.com/As-Care/t3code-care/releases/tag/v0.1.16-care.6",
        draft: true,
        body: "- Draft should be ignored",
      },
      {
        tag_name: "v0.1.16-care.5",
        html_url: "https://github.com/As-Care/t3code-care/releases/tag/v0.1.16-care.5",
        draft: false,
        published_at: "2026-12-18T08:00:00Z",
        body: "- New feature",
        assets: [
          {
            name: "T3-Code-Care-0.1.16-care.5-arm64.dmg",
            browser_download_url:
              "https://github.com/As-Care/t3code-care/releases/download/v0.1.16-care.5/T3-Code-Care-0.1.16-care.5-arm64.dmg",
          },
        ],
      },
      {
        tag_name: "v0.1.16",
        html_url: "https://github.com/As-Care/t3code-care/releases/tag/v0.1.16",
        draft: false,
        body: "- Non-care tag ignored",
      },
    ];

    const selected = selectNewerCareUpdate({
      releases,
      currentVersion: "0.1.16-care.4",
      platform: "darwin",
      arch: "arm64",
    });

    expect(selected).not.toBeNull();
    expect(selected?.version).toBe("0.1.16-care.5");
    expect(selected?.releaseUrl).toBe(
      "https://github.com/As-Care/t3code-care/releases/tag/v0.1.16-care.5",
    );
    expect(selected?.downloadUrl).toContain("T3-Code-Care-0.1.16-care.5-arm64.dmg");
    expect(selected?.releaseNotes).toHaveLength(1);
    expect(selected?.omittedReleaseCount).toBe(0);

    expect(
      selectNewerCareUpdate({
        releases,
        currentVersion: "0.1.16-care.5",
        platform: "darwin",
        arch: "arm64",
      }),
    ).toBeNull();
  });
});
