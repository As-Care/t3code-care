const fs = require("node:fs");
const { createHash } = require("node:crypto");

function releasePlan({ eventName, ref, payload }) {
  if (eventName === "push" && ref === "refs/heads/custom") return { mode: "check" };
  const manual = eventName === "workflow_dispatch" && ref === "refs/heads/custom";
  const mode = manual ? payload.inputs.mode : "release";
  if (
    manual
      ? !["test", "update"].includes(mode)
      : eventName !== "push" || !ref.startsWith("refs/tags/") || !payload.created || payload.deleted
  ) {
    throw new Error("Use custom for manual runs or push a new Care tag.");
  }
  const tag = manual ? payload.inputs.tag : ref.slice("refs/tags/".length);
  const match = /^v(\d+\.\d+\.\d+)-care\.\d+$/.exec(tag);
  if (!match || match[0] !== tag) throw new Error("Expected a tag like v0.1.16-care.3");
  return { mode, tag, version: match[1] };
}

async function checkTarget(github, context, { mode, tag }, draftId) {
  const api = github.rest.repos;
  const repo = context.repo;
  const { data: branch } = await api.getBranch({ ...repo, branch: "custom" });
  if (branch.commit.sha !== context.sha) throw new Error("Build the current custom commit.");
  if (mode === "test") return;
  const { data: commit } = await api.getCommit({ ...repo, ref: tag });
  if (mode === "release" && commit.sha !== context.sha) throw new Error("The tag moved.");
  let existing;
  try {
    existing = (await api.getReleaseByTag({ ...repo, tag })).data;
  } catch (error) {
    if (error.status !== 404) throw error;
  }
  if (mode === "release" && existing && !(draftId && existing.id === draftId && existing.draft))
    throw new Error("Release exists. Use update.");
  if (
    mode === "update" &&
    (!existing || existing.draft || existing.immutable || existing.tag_name !== tag)
  ) {
    throw new Error("Update requires an existing, published, editable Care release.");
  }
  return existing;
}

async function plan({ github, context, core }) {
  const result = releasePlan(context);
  if (result.mode !== "check") await checkTarget(github, context, result);
  for (const [key, value] of Object.entries(result)) core.setOutput(key, value);
}

const digest = (data) => createHash("sha256").update(data).digest("hex");
function verifyChecksum(name, data, checksum) {
  const hash = digest(data);
  // Git Bash uses the binary marker (*) for EXEs. macOS shasum uses a space.
  if (!data.length || ![hash + "  " + name, hash + " *" + name].includes(checksum.trimEnd()))
    throw new Error("Invalid checksum for " + name);
}
function readAssets(tag) {
  const files = new Map();
  for (const suffix of ["arm64.dmg", "x64.exe"]) {
    const name = "T3-Code-Care-" + tag.slice(1) + "-" + suffix;
    const data = fs.readFileSync("assets/" + name);
    const checksum = fs.readFileSync("assets/" + name + ".sha256", "utf8");
    verifyChecksum(name, data, checksum);
    files.set(name, data);
    files.set(name + ".sha256", Buffer.from(checksum));
  }
  const guide = "docs/releases/" + tag + "-quickstart.txt";
  if (fs.existsSync(guide)) files.set(tag + "-quickstart.txt", fs.readFileSync(guide));
  return files;
}

// Upload and verify every byte before moving any public names. Keep previous IDs until commit.
async function replaceAssets({ api, repo, release, files, run, finish, warn }) {
  const staged = [],
    backups = [];
  const rename = (id, name) => api.updateReleaseAsset({ ...repo, asset_id: id, name });
  const remove = (id) => api.deleteReleaseAsset({ ...repo, asset_id: id });
  const attempt = async (operation) => {
    try {
      await operation();
    } catch (error) {
      warn("Check release assets: " + error.message);
    }
  };
  try {
    for (const [name, data] of files) {
      const { data: asset } = await api.uploadReleaseAsset({
        ...repo,
        release_id: release.id,
        name: run + "-new-" + name,
        data,
      });
      staged.push({ name, id: asset.id });
      if (
        asset.state !== "uploaded" ||
        asset.size !== data.length ||
        asset.digest !== "sha256:" + digest(data)
      )
        throw new Error("GitHub verification failed for " + name);
    }
    for (const { name, id } of staged) {
      const old = release.assets.find((asset) => asset.name === name);
      if (old) {
        await rename(old.id, run + "-old-" + name);
        backups.push({ id: old.id, name });
      }
      await rename(id, name);
    }
    await finish();
  } catch (error) {
    for (const { id } of staged) await attempt(() => remove(id));
    for (const { id, name } of backups) await attempt(() => rename(id, name));
    throw error;
  }
  for (const { id } of backups) await attempt(() => remove(id));
}

async function publish({ github, context, core }) {
  const result = releasePlan(context);
  const { tag, mode } = result;
  if (!["release", "update"].includes(mode)) throw new Error("No publication requested");
  const api = github.rest.repos;
  const repo = context.repo;
  const files = readAssets(tag);
  const existing = await checkTarget(github, context, result);
  const notes = "docs/releases/" + tag + ".md";
  const release =
    existing ??
    (
      await api.createRelease({
        ...repo,
        tag_name: tag,
        target_commitish: context.sha,
        name: "T3 Code (Care) " + tag,
        draft: true,
        ...(fs.existsSync(notes)
          ? { body: fs.readFileSync(notes, "utf8") }
          : { generate_release_notes: true }),
      })
    ).data;
  const marker = "<!-- care-build -->";
  const block = [
    marker,
    "### Care 桌面安装包",
    "构建提交 [" +
      context.sha.slice(0, 8) +
      "](https://github.com/" +
      repo.owner +
      "/" +
      repo.repo +
      "/commit/" +
      context.sha +
      ")。同版本更新保留原标签，源码请以构建提交为准。",
    "Mac 版使用固定本地签名，未经 Apple 公证。Windows x64 版未签名。",
    ...Array.from(files.keys())
      .filter((name) => name.endsWith(".sha256"))
      .map((name) => "- `" + files.get(name).toString().trim() + "`"),
    "<!-- /care-build -->",
  ].join("\n\n");
  const body = (release.body || "")
    .replace(/<!-- care-build -->[\s\S]*?<!-- \/care-build -->/g, "")
    .replace(
      /请核对下载的 DMG，包含此次修复的安装包 SHA-256 为 `[a-f0-9]{64}`。如果校验值不同，请等附件更新后再下载。/u,
      "",
    )
    .trim();
  await replaceAssets({
    api,
    repo,
    release,
    files,
    run: "care-" + context.runId + "-" + process.env.GITHUB_RUN_ATTEMPT,
    warn: core.warning,
    finish: async () => {
      await checkTarget(github, context, result, release.id);
      const { data: fresh } = await api.getRelease({ ...repo, release_id: release.id });
      if (fresh.body !== release.body || fresh.tag_name !== tag || fresh.draft !== release.draft)
        throw new Error("Release changed during upload.");
      await api.updateRelease({
        ...repo,
        release_id: release.id,
        body: body + "\n\n" + block,
        ...(existing ? {} : { draft: false }),
      });
    },
  });
}

module.exports = { plan, publish, releasePlan, replaceAssets, checkTarget, verifyChecksum };
