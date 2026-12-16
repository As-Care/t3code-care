const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { releasePlan, replaceAssets, checkTarget, verifyChecksum } = require("./care-release.cjs");
const tag = "v0.1.16-care.2";
const manual = (mode, version = tag) => ({
  eventName: "workflow_dispatch",
  ref: "refs/heads/custom",
  payload: { inputs: { mode, tag: version } },
});
const push = { eventName: "push", ref: "refs/tags/" + tag, payload: { created: true } };
test("verifies macOS and Git Bash checksum formats against the exact installer", () => {
  const data = Buffer.from("installer");
  const hash = createHash("sha256").update(data).digest("hex");
  verifyChecksum("app.dmg", data, hash + "  app.dmg\n");
  verifyChecksum("app.exe", data, hash + " *app.exe\r\n");
  assert.throws(() => verifyChecksum("app.exe", data, hash + " *other.exe"));
  assert.throws(() => verifyChecksum("app.exe", data, "0".repeat(64) + " *app.exe"));
});
test("only new Care tags publish automatically", () => {
  assert.equal(releasePlan({ ...push, ref: "refs/heads/custom" }).mode, "check");
  assert.deepEqual(releasePlan(push), { mode: "release", tag, version: "0.1.16" });
  assert.throws(() => releasePlan({ ...push, payload: { created: false } }));
  assert.throws(() => releasePlan({ ...manual("update"), ref: "refs/heads/main" }));
  for (const mode of ["update", "test"]) assert.equal(releasePlan(manual(mode)).mode, mode);
  for (const value of ["v0.1.16", "", tag + "/bad", tag + "\n", tag + ";echo"])
    assert.throws(() => releasePlan(manual("update", value)));
});
test("updates require a published, mutable release and the current branch tip", async () => {
  const repos = {
    getBranch: async () => ({ data: { commit: { sha: "head" } } }),
    getReleaseByTag: async () => ({ data: { tag_name: tag } }),
    getCommit: async () => ({ data: { sha: "old" } }),
  };
  const check = (mode) => checkTarget({ rest: { repos } }, { sha: "head" }, { mode, tag });
  assert.equal((await check("update")).tag_name, tag);
  await assert.rejects(check("release"), /moved/);
  for (const data of [
    undefined,
    { tag_name: tag, immutable: true },
    { tag_name: tag, draft: true },
  ]) {
    repos.getReleaseByTag = async () => ({ data });
    await assert.rejects(check("update"), /existing/);
  }
  repos.getBranch = async () => ({ data: { commit: { sha: "newer" } } });
  await assert.rejects(check("update"), /current/);
});
for (const fail of ["upload", "digest", "rename", "finish", null]) {
  test(
    "asset swap " + (fail ? "restores downloads on " + fail + " failure" : "keeps unrelated files"),
    async () => {
      const original = ["old.dmg", "old.sha256", "other"];
      const assets = new Map(original.map((name, id) => [id, name]));
      let id = 3;
      const api = {
        uploadReleaseAsset: async ({ name, data }) => {
          if (fail === "upload" && id === 4) throw new Error(fail);
          assets.set(id, name);
          return {
            data: {
              id: id++,
              state: "uploaded",
              size: data.length,
              digest:
                fail === "digest"
                  ? "invalid"
                  : "sha256:" + createHash("sha256").update(data).digest("hex"),
            },
          };
        },
        updateReleaseAsset: async ({ asset_id, name }) => {
          if (fail === "rename" && asset_id === 4) throw new Error(fail);
          assert.ok(![...assets.values()].includes(name));
          assets.set(asset_id, name);
        },
        deleteReleaseAsset: async ({ asset_id }) => assets.delete(asset_id),
      };
      const action = replaceAssets({
        api,
        release: { id: 1, assets: original.map((name, id) => ({ name, id })) },
        files: new Map(original.slice(0, 2).map((name) => [name, Buffer.from(name)])),
        run: "run1",
        finish: async () => {
          if (fail === "finish") throw new Error(fail);
        },
        warn: assert.fail,
      });
      if (fail) await assert.rejects(action);
      else await action;
      assert.deepEqual([...assets.values()].sort(), original);
      assert.equal(assets.get(2), "other");
      assert.equal(assets.get(fail ? 0 : 3), original[0]);
    },
  );
}
