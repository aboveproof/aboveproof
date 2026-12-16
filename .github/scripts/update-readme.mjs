import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const USERNAME = process.env.GITHUB_USER || "aboveproof";
let activeToken = (process.env.METRICS_TOKEN || process.env.GITHUB_TOKEN || "").trim();
const FALLBACK_TOKEN = (process.env.GITHUB_TOKEN || "").trim();
const TIMEZONE = process.env.STATS_TIMEZONE || "America/New_York";

function apiHeaders(token = activeToken) {
  return {
    "User-Agent": "aboveproof-readme-updater",
    Accept: "application/vnd.github+json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".nuxt",
  "out",
  "target",
  "vendor",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
  "coverage",
  ".turbo",
  ".svelte-kit",
  ".astro",
]);

const SKIP_FILES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
  "cargo.lock",
  "poetry.lock",
  "composer.lock",
  "github-metrics.svg",
]);

const CODE_EXTS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".pyw",
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".rs",
  ".go",
  ".c",
  ".h",
  ".cpp",
  ".cc",
  ".cxx",
  ".hpp",
  ".cs",
  ".java",
  ".kt",
  ".kts",
  ".swift",
  ".rb",
  ".php",
  ".lua",
  ".sh",
  ".bash",
  ".zsh",
  ".ps1",
  ".sql",
  ".vue",
  ".svelte",
  ".astro",
]);

async function gh(path) {
  let res = await fetch(`https://api.github.com${path}`, { headers: apiHeaders() });
  if ((res.status === 401 || res.status === 403) && activeToken && activeToken !== FALLBACK_TOKEN) {
    console.warn(`METRICS_TOKEN returned ${res.status}; falling back to GITHUB_TOKEN (public repos only).`);
    activeToken = FALLBACK_TOKEN;
    res = await fetch(`https://api.github.com${path}`, { headers: apiHeaders() });
  }
  if (!res.ok) {
    throw new Error(`GitHub API ${path} failed: ${res.status} ${res.statusText}`);
  }
  return res.json();
}

async function fetchUserEmails(user) {
  const emails = new Set([
    `${USERNAME.toLowerCase()}@users.noreply.github.com`,
    ...(user?.id ? [`${user.id}+${USERNAME.toLowerCase()}@users.noreply.github.com`] : []),
    ...(user?.email ? [user.email.toLowerCase()] : []),
  ]);

  if (activeToken) {
    try {
      const list = await gh("/user/emails");
      if (Array.isArray(list)) {
        for (const item of list) {
          if (item?.email) emails.add(item.email.toLowerCase());
        }
      }
    } catch {
      // token may not include user:email scope; author name matching still covers commits
    }
  }
  return emails;
}

async function ghGraphQL(query, variables = {}) {
  if (!activeToken) return null;
  let res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { ...apiHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  if ((res.status === 401 || res.status === 403) && activeToken !== FALLBACK_TOKEN && FALLBACK_TOKEN) {
    activeToken = FALLBACK_TOKEN;
    res = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: { ...apiHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
  }
  if (!res.ok) return null;
  const json = await res.json();
  if (json.errors?.length) {
    console.warn("GraphQL warnings:", json.errors.map((e) => e.message).join("; "));
  }
  return json.data || null;
}

async function fetchPrAndIssueStats() {
  // Prefer GraphQL (counts both public AND private PRs, merged PRs, open PRs, issues, and reviews)
  const gql = `
    query($login: String!) {
      user(login: $login) {
        pullRequests { totalCount }
        mergedPRs: pullRequests(states: MERGED) { totalCount }
        openPRs: pullRequests(states: OPEN) { totalCount }
        issues { totalCount }
        contributionsCollection {
          totalPullRequestContributions
          totalPullRequestReviewContributions
          restrictedContributionsCount
        }
      }
    }
  `;
  try {
    const data = await ghGraphQL(gql, { login: USERNAME });
    const u = data?.user;
    if (u) {
      return {
        prsTotal: u.pullRequests?.totalCount || 0,
        prsMerged: u.mergedPRs?.totalCount || 0,
        prsOpen: u.openPRs?.totalCount || 0,
        issuesTotal: u.issues?.totalCount || 0,
        reviewsTotal: u.contributionsCollection?.totalPullRequestReviewContributions || 0,
      };
    }
  } catch (err) {
    console.warn("GraphQL PR/issue query failed, falling back to REST search:", err.message);
  }

  // REST fallback
  try {
    const [allPrs, mergedPrs, openPrs, allIssues] = await Promise.all([
      gh(`/search/issues?q=type:pr+author:${encodeURIComponent(USERNAME)}&per_page=1`),
      gh(`/search/issues?q=type:pr+is:merged+author:${encodeURIComponent(USERNAME)}&per_page=1`),
      gh(`/search/issues?q=type:pr+is:open+author:${encodeURIComponent(USERNAME)}&per_page=1`),
      gh(`/search/issues?q=type:issue+author:${encodeURIComponent(USERNAME)}&per_page=1`),
    ]);
    return {
      prsTotal: allPrs?.total_count || 0,
      prsMerged: mergedPrs?.total_count || 0,
      prsOpen: openPrs?.total_count || 0,
      issuesTotal: allIssues?.total_count || 0,
      reviewsTotal: 0,
    };
  } catch {
    return { prsTotal: 0, prsMerged: 0, prsOpen: 0, issuesTotal: 0, reviewsTotal: 0 };
  }
}

async function fetchAllRepos() {
  const all = [];
  let useAuthEndpoint = Boolean(activeToken);

  for (let page = 1; page <= 10; page++) {
    let batch;
    if (useAuthEndpoint) {
      try {
        batch = await gh(
          `/user/repos?affiliation=owner,collaborator,organization_member&visibility=all&per_page=100&sort=pushed&page=${page}`
        );
      } catch {
        useAuthEndpoint = false;
        page = 0;
        all.length = 0;
        continue;
      }
    } else {
      batch = await gh(`/users/${USERNAME}/repos?type=all&per_page=100&sort=pushed&page=${page}`);
    }

    if (!Array.isArray(batch) || batch.length === 0) break;
    all.push(...batch);
    if (batch.length < 100) break;
  }

  // Deduplicate by full_name
  const seen = new Set();
  return all.filter((r) => {
    const key = (r.full_name || r.name || "").toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function countDirLines(dir) {
  let total = 0;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = join(dir, entry.name);

    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      total += countDirLines(fullPath);
      continue;
    }

    if (!entry.isFile()) continue;
    const lower = entry.name.toLowerCase();
    if (SKIP_FILES.has(lower) || lower.endsWith(".min.js") || lower.endsWith(".min.css")) {
      continue;
    }
    if (!CODE_EXTS.has(extname(lower))) continue;

    try {
      const buf = readFileSync(fullPath);
      if (buf.length === 0 || buf.length > 2 * 1024 * 1024) continue;
      if (buf.includes(0)) continue;

      const text = buf.toString("utf8");
      for (const line of text.split(/\r?\n/)) {
        if (line.trim().length > 0) total++;
      }
    } catch {
      // ignore unreadable files
    }
  }

  return total;
}

function isBotAuthor(name, email) {
  return (
    name.includes("[bot]") ||
    email.includes("[bot]") ||
    email === "actions@github.com" ||
    name === "github-actions" ||
    name === "dependabot"
  );
}

function gitAuthArgs() {
  if (!activeToken) return [];
  const basic = Buffer.from(`x-access-token:${activeToken}`).toString("base64");
  return ["-c", `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`];
}

async function analyzeRepo(repo, workRoot, knownNames, knownEmails) {
  if (!repo.size) return { lines: 0, branches: 0, commits: [] };

  const targetDir = join(workRoot, repo.name);
  const auth = gitAuthArgs();
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };

  try {
    // 1. Shallow clone default branch for fast, exact LOC count
    await execFileAsync(
      "git",
      [...auth, "clone", "--depth", "1", "--quiet", repo.clone_url, targetDir],
      { timeout: 60_000, env }
    );
    const lines = countDirLines(targetDir);

    // 2. Fetch commit metadata across ALL branches (tree:0 skips blobs & trees so even large forks stay fast)
    try {
      await execFileAsync(
        "git",
        ["-C", targetDir, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
        { timeout: 10_000, env }
      );
      await execFileAsync(
        "git",
        [...auth, "-C", targetDir, "fetch", "--quiet", "--no-tags", "--unshallow", "--filter=tree:0", "origin"],
        { timeout: 60_000, env }
      );
    } catch {
      // Fallback if repo was not shallow or partial clone was rejected
      try {
        await execFileAsync(
          "git",
          [...auth, "-C", targetDir, "fetch", "--quiet", "--no-tags", "--filter=tree:0", "origin"],
          { timeout: 60_000, env }
        );
      } catch {
        // Proceed with whatever history is available locally
      }
    }

    // 3. Count remote branches
    let branches = 1;
    try {
      const { stdout: refOut } = await execFileAsync(
        "git",
        ["-C", targetDir, "for-each-ref", "--format=%(refname:short)", "refs/remotes/origin"],
        { timeout: 10_000, env }
      );
      const list = refOut
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && s !== "origin/HEAD");
      if (list.length > 0) branches = list.length;
    } catch {
      branches = 1;
    }

    // 4. Collect all commits authored by the user across all branches
    const commits = [];
    try {
      const { stdout: logOut } = await execFileAsync(
        "git",
        ["-C", targetDir, "log", "--all", "--format=%H|%aI|%an|%ae"],
        { timeout: 20_000, maxBuffer: 64 * 1024 * 1024, env }
      );
      for (const line of logOut.split(/\r?\n/)) {
        if (!line) continue;
        const parts = line.split("|");
        if (parts.length < 4) continue;
        const [sha, dateIso, rawName, rawEmail] = parts;
        const name = rawName.trim().toLowerCase();
        const email = rawEmail.trim().toLowerCase();
        if (isBotAuthor(name, email)) continue;
        if (knownEmails.has(email) || knownNames.has(name)) {
          commits.push({ sha, dateIso });
        }
      }
    } catch {
      // ignore log errors
    }

    return { lines, branches, commits };
  } catch (err) {
    console.warn(`Skipped ${repo.private ? "(private repo)" : repo.name}: ${err.message}`);
    return { lines: 0, branches: 0, commits: [] };
  } finally {
    rmSync(targetDir, { recursive: true, force: true });
  }
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const current = idx++;
      results[current] = await fn(items[current], current);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function toLocalDateKey(dt) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(dt);
  const y = parts.find((p) => p.type === "year")?.value;
  const m = parts.find((p) => p.type === "month")?.value;
  const d = parts.find((p) => p.type === "day")?.value;
  return `${y}-${m}-${d}`;
}

function computeStreaksAndSparkline(commitDates) {
  const countsByDay = new Map();
  for (const iso of commitDates) {
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) continue;
    const key = toLocalDateKey(dt);
    countsByDay.set(key, (countsByDay.get(key) || 0) + 1);
  }

  // Build ordered list of last 365 days in local timezone
  const today = new Date();
  const days365 = [];
  for (let offset = 364; offset >= 0; offset--) {
    const d = new Date(today.getTime() - offset * 24 * 60 * 60 * 1000);
    const key = toLocalDateKey(d);
    if (days365.length === 0 || days365[days365.length - 1].key !== key) {
      days365.push({ key, count: countsByDay.get(key) || 0 });
    }
  }

  let longest = 0;
  let run = 0;
  for (const d of days365) {
    if (d.count > 0) {
      run++;
      if (run > longest) longest = run;
    } else {
      run = 0;
    }
  }

  let current = 0;
  let i = days365.length - 1;
  if (i >= 0 && days365[i].count === 0) i--;
  while (i >= 0 && days365[i].count > 0) {
    current++;
    i--;
  }

  const last30 = days365.slice(-30);
  const max = Math.max(...last30.map((d) => d.count), 1);
  const blocks = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];
  const sparkline = last30
    .map((d) => {
      if (d.count === 0) return "·";
      const idx = Math.min(blocks.length - 1, Math.floor((d.count / max) * (blocks.length - 1)));
      return blocks[idx];
    })
    .join("");

  const total30 = last30.reduce((sum, d) => sum + d.count, 0);
  return { current, longest, sparkline, total30 };
}

function formatHour(h) {
  const mod = ((h % 24) + 24) % 24;
  if (mod === 0) return "12am";
  if (mod < 12) return `${mod}am`;
  if (mod === 12) return "12pm";
  return `${mod - 12}pm`;
}

function computePeakHours(timestamps) {
  if (!timestamps.length) return null;
  const buckets = new Array(24).fill(0);
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: TIMEZONE,
    hour: "numeric",
    hour12: false,
  });

  for (const ts of timestamps) {
    const dt = new Date(ts);
    if (Number.isNaN(dt.getTime())) continue;
    const h = Number(fmt.format(dt)) % 24;
    if (h >= 0 && h < 24) buckets[h]++;
  }

  let bestStart = 0;
  let bestSum = -1;
  for (let start = 0; start < 24; start++) {
    const sum =
      buckets[start] +
      buckets[(start + 1) % 24] +
      buckets[(start + 2) % 24] +
      buckets[(start + 3) % 24];
    if (sum > bestSum) {
      bestSum = sum;
      bestStart = start;
    }
  }

  if (bestSum <= 0) return null;
  const tzShort =
    new Intl.DateTimeFormat("en-US", { timeZone: TIMEZONE, timeZoneName: "short" })
      .formatToParts(new Date())
      .find((p) => p.type === "timeZoneName")?.value || "";
  return `${formatHour(bestStart)} - ${formatHour(bestStart + 4)}${tzShort ? ` ${tzShort}` : ""}`;
}

function fmtNum(n) {
  return n.toLocaleString("en-US");
}

async function main() {
  const [user, ownRepos, prStats] = await Promise.all([
    gh(`/users/${USERNAME}`),
    fetchAllRepos(),
    fetchPrAndIssueStats(),
  ]);

  const knownEmails = await fetchUserEmails(user);
  const knownNames = new Set([
    USERNAME.toLowerCase(),
    ...(user?.name ? [user.name.toLowerCase()] : []),
  ]);

  const publicRepos = ownRepos.filter((r) => !r.private);
  const privateRepos = ownRepos.filter((r) => r.private);
  const forkedRepos = ownRepos.filter((r) => r.fork);
  const totalStars = ownRepos.reduce((sum, r) => sum + (r.stargazers_count || 0), 0);
  const forksReceived = ownRepos.reduce((sum, r) => sum + (r.forks_count || 0), 0);

  const workRoot = mkdtempSync(join(tmpdir(), "aboveproof-loc-"));
  let publicLines = 0;
  let privateLines = 0;
  let totalBranches = 0;
  const seenCommits = new Map(); // sha -> dateIso

  try {
    const results = await mapWithConcurrency(ownRepos, 4, (repo) =>
      analyzeRepo(repo, workRoot, knownNames, knownEmails)
    );
    for (let i = 0; i < ownRepos.length; i++) {
      if (ownRepos[i].private) privateLines += results[i].lines;
      else publicLines += results[i].lines;
      totalBranches += results[i].branches;
      for (const c of results[i].commits) {
        if (!seenCommits.has(c.sha)) {
          seenCommits.set(c.sha, c.dateIso);
        }
      }
    }
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }

  const totalLines = publicLines + privateLines;
  const commitDates = [...seenCommits.values()];
  const totalCommits = seenCommits.size;

  const nonProfileRepos = ownRepos.filter(
    (r) => r.name.toLowerCase() !== USERNAME.toLowerCase()
  );
  const latestAnyRepo = nonProfileRepos[0] || null;
  const latestTags = [];
  if (latestAnyRepo?.private) latestTags.push("private");
  if (latestAnyRepo?.fork) latestTags.push("fork");
  const latestTagStr = latestTags.length ? ` [${latestTags.join(", ")}]` : "";
  const latestPushLabel = latestAnyRepo
    ? `${latestAnyRepo.name}${latestTagStr} (${latestAnyRepo.language || "misc"})`
    : null;

  const repoParts = [`${publicRepos.length} public`];
  if (privateRepos.length > 0) repoParts.push(`${privateRepos.length} private`);
  if (forkedRepos.length > 0) repoParts.push(`${forkedRepos.length} forks`);
  const reposSummary = `${ownRepos.length} total (${repoParts.join(", ")}) · ${totalBranches} branches`;

  const locSummary =
    privateLines > 0
      ? `${fmtNum(totalLines)} (${fmtNum(publicLines)} public, ${fmtNum(privateLines)} private)`
      : `${fmtNum(totalLines)}`;

  const prParts = [];
  if (prStats.prsMerged > 0) prParts.push(`${fmtNum(prStats.prsMerged)} merged`);
  if (prStats.prsOpen > 0) prParts.push(`${fmtNum(prStats.prsOpen)} open`);
  const prSummary =
    `${fmtNum(prStats.prsTotal)} total` +
    (prParts.length ? ` (${prParts.join(", ")})` : "") +
    (prStats.issuesTotal > 0 ? ` · ${fmtNum(prStats.issuesTotal)} issues` : "") +
    (prStats.reviewsTotal > 0 ? ` · ${fmtNum(prStats.reviewsTotal)} reviews` : "");

  const streakInfo = computeStreaksAndSparkline(commitDates);
  const peakHours = computePeakHours(commitDates);
  const updatedStr = new Intl.DateTimeFormat("en-US", {
    timeZone: TIMEZONE,
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date());

  const lines = [
    "```text",
    `${USERNAME}@github`,
    `${"─".repeat(60)}`,
    `  repos          ${reposSummary}`,
    `  lines of code  ${locSummary}`,
    `  commits        ${fmtNum(totalCommits)} total · ${fmtNum(streakInfo.total30)} in last 30d`,
    `  pull requests  ${prSummary}`,
    `  activity       ${totalStars} stars · ${forksReceived} forks · ${user.followers} followers`,
    `  streak         ${streakInfo.current} ${streakInfo.current === 1 ? "day" : "days"} (longest: ${streakInfo.longest} days)`,
    `  last 30 days   ${streakInfo.sparkline}  (${streakInfo.total30})`,
    ...(peakHours ? [`  peak hours     ${peakHours}`] : []),
    ...(latestPushLabel ? [`  latest push    ${latestPushLabel}`] : []),
    `  updated        ${updatedStr}`,
    "```",
  ];

  const block = lines.join("\n");
  const readmePath = "README.md";
  const readme = readFileSync(readmePath, "utf8");
  const startTag = "<!--START_SECTION:stats-->";
  const endTag = "<!--END_SECTION:stats-->";

  const startIdx = readme.indexOf(startTag);
  const endIdx = readme.indexOf(endTag);
  if (startIdx === -1 || endIdx === -1) {
    throw new Error("Could not find START_SECTION:stats / END_SECTION:stats markers in README.md");
  }

  const stripUpdatedLine = (text) =>
    text.replace(/^\s*updated\s+.*$/gm, "").trim();

  const existingSection = readme.slice(startIdx + startTag.length, endIdx);
  const statsChanged = stripUpdatedLine(existingSection) !== stripUpdatedLine(block);

  const updated =
    readme.slice(0, startIdx + startTag.length) +
    "\n" +
    block +
    "\n" +
    readme.slice(endIdx);

  if (statsChanged && updated !== readme) {
    writeFileSync(readmePath, updated, "utf8");
    console.log(
      `Updated README.md (${fmtNum(totalLines)} lines, ${fmtNum(totalCommits)} commits across ${ownRepos.length} repos / ${totalBranches} branches).`
    );
  } else {
    console.log("README.md stats unchanged; skipping commit.");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
