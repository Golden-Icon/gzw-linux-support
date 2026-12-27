export const SITE_URL = "https://golden-icon.github.io/gzw-linux-support/";

export function parseArgs(argv) {
  const args = { login: false, dryRun: false, noPush: false, help: false };
  for (const token of argv) {
    if (token === "--login") args.login = true;
    else if (token === "--dry-run") args.dryRun = true;
    else if (token === "--no-push") args.noPush = true;
    else if (token === "--help" || token === "-h") args.help = true;
    else throw new Error(`Unknown option: ${token}`);
  }
  return args;
}

export async function waitForBuild({
  getLatestBuild,
  sha,
  attempts = 36,
  intervalMs = 5000,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  let last = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    last = await getLatestBuild();
    if (last?.commit === sha) {
      if (last.status === "built") return last;
      if (last.status === "errored") {
        throw new Error(`Pages build failed: ${last.error?.message ?? "unknown error"}`);
      }
    }
    if (attempt < attempts - 1) await sleep(intervalMs);
  }
  throw new Error(
    `Timed out waiting for Pages build of ${sha} (last status: ${last?.status ?? "none"} for ${last?.commit ?? "none"})`,
  );
}

export async function runUpdate(args, deps, log = console.log) {
  const before = deps.readSnapshot();
  log("Scraping Discord thread...");
  const raw = await deps.acquire();
  log("Ingesting snapshot...");
  await deps.ingest(raw);
  const afterText = deps.readSnapshot();
  if (afterText === before) {
    log("Snapshot unchanged; nothing to commit.");
    return { changed: false, committed: false, pushed: false };
  }

  const after = JSON.parse(afterText);
  const count = after.messages.length;
  const scrapedAt = after.scrapedAt;

  log("Verifying snapshot and running tests...");
  await deps.verify();
  await deps.test();

  if (args.dryRun) {
    log(`Dry run: ${count} messages, snapshot ${scrapedAt}. Nothing committed.`);
    return { changed: true, committed: false, pushed: false, count, scrapedAt };
  }

  const message = `chore: refresh snapshot (${count} messages)`;
  const sha = await deps.commit(message, !args.noPush);
  if (args.noPush) {
    log(`Committed ${sha} locally (not pushed): ${count} messages, snapshot ${scrapedAt}.`);
    return { changed: true, committed: true, pushed: false, sha, count, scrapedAt };
  }

  log(`Pushed ${sha}; waiting for GitHub Pages...`);
  const build = await deps.waitForBuild(sha);
  log("Build is live; confirming published snapshot...");
  await deps.checkLive(after);
  log(`Live snapshot: ${count} messages, updated ${scrapedAt}`);
  log(SITE_URL);
  return { changed: true, committed: true, pushed: true, sha, count, scrapedAt, build };
}
