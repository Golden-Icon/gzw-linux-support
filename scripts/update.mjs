import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";

import { chromium } from "playwright-core";

import { parseArgs, runUpdate, waitForBuild } from "./lib/update-core.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SNAPSHOT_PATH = path.join(ROOT, "data", "messages.json");
const SCRAPER_PATH = path.join(ROOT, "scripts", "scrape.browser.js");
const INGEST_PATH = path.join(ROOT, "scripts", "ingest.mjs");
const VERIFY_PATH = path.join(ROOT, "scripts", "verify.mjs");
const THREAD_URL = "https://discord.com/channels/1166365362158313522/1562744057388728382";
const PROFILE_DIR =
  process.env.GZW_PROFILE_DIR || path.join(os.homedir(), ".local", "share", "gzw-update", "profile");

export function findChromium() {
  if (process.env.GZW_CHROMIUM) {
    if (!existsSync(process.env.GZW_CHROMIUM)) {
      throw new Error(`GZW_CHROMIUM does not exist: ${process.env.GZW_CHROMIUM}`);
    }
    return process.env.GZW_CHROMIUM;
  }

  const cacheRoot = path.join(os.homedir(), ".cache", "ms-playwright");
  if (existsSync(cacheRoot)) {
    const revisions = readdirSync(cacheRoot)
      .map((name) => ({ name, rev: Number(/^chromium-(\d+)$/.exec(name)?.[1] ?? NaN) }))
      .filter((entry) => Number.isFinite(entry.rev))
      .sort((a, b) => b.rev - a.rev);
    for (const { name } of revisions) {
      for (const relative of ["chrome-linux64/chrome", "chrome-linux/chrome"]) {
        const candidate = path.join(cacheRoot, name, relative);
        if (existsSync(candidate)) return candidate;
      }
    }
  }

  for (const candidate of ["/usr/bin/brave-browser", "/usr/bin/brave", "/usr/bin/chromium", "/usr/bin/google-chrome"]) {
    if (existsSync(candidate)) return candidate;
  }

  throw new Error("No Chromium-based browser found. Install Playwright Chromium or set GZW_CHROMIUM.");
}

async function launchProfile(headless) {
  mkdirSync(PROFILE_DIR, { recursive: true });
  return chromium.launchPersistentContext(PROFILE_DIR, {
    executablePath: findChromium(),
    headless,
    viewport: { width: 1280, height: 900 },
    args: ["--no-sandbox"],
  });
}

export async function login() {
  const context = await launchProfile(false);
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(THREAD_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
    console.log("Log in to Discord in the opened browser window and open the thread.");
    console.log("When the thread is visible, press Enter here to save the session.");
    const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
    await prompt.question("");
    prompt.close();
  } finally {
    await context.close();
  }
  console.log(`Session saved in ${PROFILE_DIR}`);
}

export async function acquire() {
  if (!existsSync(PROFILE_DIR)) {
    throw new Error("No saved Discord session. Run `npm run update:login` first.");
  }
  const context = await launchProfile(true);
  let result;
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(THREAD_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
    const sessionError =
      "Discord thread did not load; the saved session may be missing or expired. Run `npm run update:login`.";
    if (new URL(page.url()).pathname.startsWith("/login")) throw new Error(sessionError);
    try {
      await page.waitForSelector('[aria-label^="Messages in "]', { timeout: 45000 });
    } catch {
      throw new Error(sessionError);
    }
    const source = readFileSync(SCRAPER_PATH, "utf8");
    await page.evaluate(() => {
      window.__GZW_NO_AUTORUN = true;
    });
    await page.evaluate(source);
    result = await page.evaluate(() => window.__gzwScrape({ download: false, log: false }));
    if (!result || !Array.isArray(result.messages)) {
      throw new Error("Scraper returned no messages.");
    }
  } finally {
    await context.close();
  }

  const dir = mkdtempSync(path.join(os.tmpdir(), "gzw-update-"));
  const rawPath = path.join(dir, "raw-scrape.json");
  writeFileSync(rawPath, JSON.stringify(result, null, 2));
  console.log(`Raw scrape saved: ${rawPath}`);
  return rawPath;
}

const deps = {
  readSnapshot: () => readFileSync(SNAPSHOT_PATH, "utf8"),
  acquire,
  ingest(rawPath) {
    execFileSync(process.execPath, [INGEST_PATH, rawPath], { cwd: ROOT, stdio: "inherit" });
  },
  verify() {
    execFileSync(process.execPath, [VERIFY_PATH], { cwd: ROOT, stdio: "inherit" });
  },
  test() {
    execFileSync("npm", ["test", "--silent"], { cwd: ROOT, stdio: "inherit" });
  },
  commit(message, push) {
    execFileSync("git", ["add", "--", "data/messages.json"], { cwd: ROOT, stdio: "inherit" });
    execFileSync("git", ["commit", "-m", message, "--", "data/messages.json"], {
      cwd: ROOT,
      stdio: "inherit",
    });
    if (push) {
      execFileSync("git", ["push"], { cwd: ROOT, stdio: "inherit" });
    }
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
  },
  async waitForBuild(sha) {
    return waitForBuild({
      sha,
      getLatestBuild: async () => {
        const output = execFileSync(
          "gh",
          ["api", "repos/Golden-Icon/gzw-linux-support/pages/builds/latest"],
          { cwd: ROOT, encoding: "utf8" },
        );
        return JSON.parse(output);
      },
    });
  },
  async checkLive(expected) {
    let last = null;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const response = await fetch(
        `https://golden-icon.github.io/gzw-linux-support/data/messages.json?ts=${Date.now()}`,
        { cache: "no-store" },
      );
      if (response.ok) {
        last = await response.json();
        if (
          last.messages?.length === expected.messages.length &&
          last.scrapedAt === expected.scrapedAt
        ) {
          return;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
    throw new Error(
      `Live snapshot does not match (live: ${last?.messages?.length ?? "unavailable"} messages, ${last?.scrapedAt ?? "n/a"}; expected ${expected.messages.length}, ${expected.scrapedAt}).`,
    );
  },
};

const USAGE = `Usage:
  npm run update                 Scrape, ingest, verify, commit, push, wait for Pages, confirm live
  npm run update -- --dry-run    Scrape and validate only; do not commit or push
  npm run update -- --no-push    Commit locally; do not push or wait for Pages
  npm run update:login           Open a browser to log in to Discord and save the session`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }
  if (args.login) {
    await login();
    return;
  }
  await runUpdate(args, deps, console.log);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message || error);
    process.exitCode = 1;
  });
}
