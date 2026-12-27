import test from "node:test";
import assert from "node:assert/strict";

import { parseArgs, runUpdate, waitForBuild } from "../scripts/lib/update-core.mjs";

function snapshot(count, scrapedAt = "2026-12-26T10:00:00.000Z") {
  return JSON.stringify({
    scrapedAt,
    messages: Array.from({ length: count }, (_, i) => ({ id: String(i + 1), content: `m${i}` })),
  });
}

function deps(overrides = {}) {
  const callsLog = { acquire: 0, ingest: 0, verify: 0, test: 0, commit: [], build: [], live: 0 };
  let current = snapshot(3);
  const base = {
    readSnapshot() {
      return current;
    },
    async acquire() {
      callsLog.acquire += 1;
      return { messages: [] };
    },
    ingest() {
      callsLog.ingest += 1;
      current = snapshot(4);
    },
    verify() {
      callsLog.verify += 1;
    },
    test() {
      callsLog.test += 1;
    },
    async commit(message, push) {
      callsLog.commit.push({ message, push });
      return "abc123";
    },
    async waitForBuild(sha) {
      callsLog.build.push(sha);
      return { status: "built", commit: sha };
    },
    async checkLive(snapshotValue) {
      callsLog.live += 1;
      assert.equal(snapshotValue.messages.length, 4);
    },
    ...overrides,
  };
  return Object.assign(base, { calls: callsLog });
}

const DEFAULT_ARGS = { login: false, dryRun: false, noPush: false, help: false };

test("parseArgs defaults and flags", () => {
  assert.deepEqual(parseArgs([]), { login: false, dryRun: false, noPush: false, help: false });
  assert.deepEqual(parseArgs(["--login"]), { login: true, dryRun: false, noPush: false, help: false });
  assert.deepEqual(parseArgs(["--dry-run", "--no-push"]), {
    login: false,
    dryRun: true,
    noPush: true,
    help: false,
  });
  assert.deepEqual(parseArgs(["--help"]), { login: false, dryRun: false, noPush: false, help: true });
  assert.throws(() => parseArgs(["--bogus"]), /Unknown option/);
});

test("waitForBuild ignores builds for older commits and waits for the matching one", async () => {
  const builds = [
    { status: "built", commit: "old" },
    { status: "building", commit: "abc123" },
    { status: "built", commit: "abc123" },
  ];
  const sleeps = [];
  const result = await waitForBuild({
    getLatestBuild: async () => builds.shift(),
    sha: "abc123",
    attempts: 5,
    intervalMs: 10,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  assert.equal(result.status, "built");
  assert.equal(result.commit, "abc123");
  assert.equal(sleeps.length, 2);
});

test("waitForBuild throws the build error when the matching commit errored", async () => {
  await assert.rejects(
    waitForBuild({
      getLatestBuild: async () => ({ status: "errored", commit: "abc123", error: { message: "Page build failed." } }),
      sha: "abc123",
      attempts: 3,
      sleep: async () => {},
    }),
    /Pages build failed: Page build failed\./,
  );
});

test("waitForBuild throws on timeout when the matching commit never builds", async () => {
  let sleeps = 0;
  await assert.rejects(
    waitForBuild({
      getLatestBuild: async () => ({ status: "building", commit: "abc123" }),
      sha: "abc123",
      attempts: 3,
      sleep: async () => {
        sleeps += 1;
      },
    }),
    /Timed out waiting for Pages build/,
  );
  assert.equal(sleeps, 2);
});

test("runUpdate commits, pushes, waits for the build and checks live", async () => {
  const d = deps();
  const logs = [];
  const result = await runUpdate(DEFAULT_ARGS, d, (line) => logs.push(line));
  assert.equal(d.calls.acquire, 1);
  assert.equal(d.calls.ingest, 1);
  assert.equal(d.calls.verify, 1);
  assert.equal(d.calls.test, 1);
  assert.deepEqual(d.calls.commit, [{ message: "chore: refresh snapshot (4 messages)", push: true }]);
  assert.deepEqual(d.calls.build, ["abc123"]);
  assert.equal(d.calls.live, 1);
  assert.equal(result.changed, true);
  assert.equal(result.pushed, true);
  assert.equal(result.sha, "abc123");
  assert.equal(result.count, 4);
  assert.ok(logs.some((line) => line.includes("https://golden-icon.github.io/gzw-linux-support/")));
});

test("runUpdate dry run stops before commit and push", async () => {
  const d = deps();
  const result = await runUpdate({ ...DEFAULT_ARGS, dryRun: true }, d, () => {});
  assert.equal(d.calls.verify, 1);
  assert.equal(d.calls.test, 1);
  assert.equal(d.calls.commit.length, 0);
  assert.equal(d.calls.build.length, 0);
  assert.equal(d.calls.live, 0);
  assert.equal(result.committed, false);
  assert.equal(result.changed, true);
});

test("runUpdate reports unchanged snapshot without verifying or committing", async () => {
  const d = deps({
    ingest() {
      d.calls.ingest += 1;
      // leave snapshot text untouched
    },
  });
  const result = await runUpdate(DEFAULT_ARGS, d, () => {});
  assert.equal(result.changed, false);
  assert.equal(d.calls.verify, 0);
  assert.equal(d.calls.test, 0);
  assert.equal(d.calls.commit.length, 0);
});

test("runUpdate stops before commit when verification fails", async () => {
  const d = deps({
    verify() {
      d.calls.verify += 1;
      throw new Error("snapshot invalid");
    },
  });
  await assert.rejects(runUpdate(DEFAULT_ARGS, d, () => {}), /snapshot invalid/);
  assert.equal(d.calls.test, 0);
  assert.equal(d.calls.commit.length, 0);
});

test("runUpdate stops before commit when tests fail", async () => {
  const d = deps({
    test() {
      d.calls.test += 1;
      throw new Error("tests failed");
    },
  });
  await assert.rejects(runUpdate(DEFAULT_ARGS, d, () => {}), /tests failed/);
  assert.equal(d.calls.commit.length, 0);
});

test("runUpdate with noPush commits locally and skips Pages and live checks", async () => {
  const d = deps();
  const result = await runUpdate({ ...DEFAULT_ARGS, noPush: true }, d, () => {});
  assert.deepEqual(d.calls.commit, [{ message: "chore: refresh snapshot (4 messages)", push: false }]);
  assert.equal(d.calls.build.length, 0);
  assert.equal(d.calls.live, 0);
  assert.equal(result.pushed, false);
  assert.equal(result.committed, true);
});

test("runUpdate fails when the live snapshot does not match", async () => {
  const d = deps({
    async checkLive() {
      d.calls.live += 1;
      throw new Error("live snapshot is stale");
    },
  });
  await assert.rejects(runUpdate(DEFAULT_ARGS, d, () => {}), /live snapshot is stale/);
});
