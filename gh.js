// GitHub data for the panel. Every `gh` call runs on THIS machine, with this
// machine's gh login, even when the active space is on another machine. On a
// remote space only `git` is run there (to read the remote URL and branch);
// that does not touch GitHub or need an account.

import { appHome, exec, home, readTextFile, window, writeTextFile } from "herdr";
import {
  choosePrs,
  classifyGhFailure,
  createPrArgs,
  createdPrUrl,
  ghPathFrom,
  parseRemoteConfig,
  pickRemote,
  sortIssues,
} from "./lib.js";

const FIELDS = [
  "number",
  "title",
  "state",
  "isDraft",
  "url",
  "headRefName",
  "baseRefName",
  "author",
  "statusCheckRollup",
  "mergeable",
  "mergeStateStatus",
  "updatedAt",
  "isCrossRepository",
];
/** For the fallback `--state all` call: merged and closed rows show no merge
 *  verdict, and mergeability makes GitHub compute a merge for every PR. */
const FIELDS_WITHOUT_MERGE = FIELDS.filter(
  (field) => field !== "mergeable" && field !== "mergeStateStatus",
);
/** Issues are lighter than pull requests: no checks or mergeability to ask for. */
const ISSUE_FIELDS = ["number", "title", "state", "url", "author", "labels", "updatedAt"];
const GH_TIMEOUT = 20_000;
/** A list of 100 PRs with mergeability asks GitHub to compute 100 merges. */
const LIST_TIMEOUT = 30_000;
const GIT_TIMEOUT = 10_000;
const REPO_TTL = 5 * 60_000;

/** Remote URLs rarely change, and a remote space pays for every git call. */
const repos = new Map();

export class GhError extends Error {
  /**
   * @param {string} kind
   * @param {string} message
   * @param {string} [detail]
   */
  constructor(kind, message, detail = "") {
    super(message);
    this.name = "GhError";
    this.kind = kind;
    this.detail = detail;
  }
}

const textOf = (error) => String(error?.message ?? error ?? "");

/** Recent resolution/exec steps, shown in the panel's diagnostics block. */
const logLines = [];
const LOG_LIMIT = 100;

function log(message) {
  const line = `${new Date().toISOString().slice(11, 19)} ${message}`;
  logLines.push(line);
  if (logLines.length > LOG_LIMIT) logLines.shift();
  console.log(`[gh-prs] ${message}`);
}

/** @returns {string[]} */
export function diagnostics() {
  return logLines.slice();
}

/** Adds a panel-level note (for confirming which build is loaded). */
export function note(message) {
  log(message);
}

let saveChain = Promise.resolve();
let savedText = null;

/** Mirrors the in-panel log to ~/.config/herdr-app/gh-prs-debug.log so it can
 *  be inspected without the panel. Never lets a logging failure break data. */
export function saveDiagnostics() {
  saveChain = saveChain.then(async () => {
    const text = `${logLines.join("\n")}\n`;
    if (text === savedText) return;
    try {
      const path = `${appHome()}/gh-prs-debug.log`;
      const old = await readTextFile(path);
      await writeTextFile(path, text, old);
      savedText = text;
    } catch {
      // Diagnostics are best-effort.
    }
  });
  return saveChain;
}

let loggedEnvironment = false;

/** Record the HOME and PATH the mod's `exec` actually sees. */
async function logEnvironment() {
  if (loggedEnvironment) return;
  loggedEnvironment = true;
  log("--- environment ---");
  try {
    const result = isWindows()
      ? await exec("cmd", ["/c", "echo HOME=%HOME%& echo PATH=%PATH%"], { timeout: 5_000 })
      : await exec("sh", ["-c", 'printf "HOME=%s\\nPATH=%s\\n" "$HOME" "$PATH"'], {
          timeout: 5_000,
        });
    for (const line of result.stdout.trim().split(/\r?\n/)) {
      if (line) log(line);
    }
  } catch (error) {
    log(`environment check failed: ${textOf(error).slice(0, 200)}`);
  }
}

/** Herdr's GUI/core PATH is often the launchd one: no mise, asdf, nix or
 *  interactive-shell additions. Resolve gh once instead of trusting `gh` to
 *  be on PATH. */
let ghExecutable = null;
let ghLookup = null;
let ghMissingAt = 0;
const GH_MISSING_TTL = 30_000;

const isWindows = () => (window()?.platform ?? "linux") === "windows";

function joinPath(...parts) {
  return parts.filter(Boolean).join(isWindows() ? "\\" : "/");
}

/** True when this path is a working GitHub CLI. */
async function works(path) {
  try {
    const result = await exec(path, ["--version"], { timeout: 5_000 });
    const ok = result.code === 0 && /gh version/i.test(result.stdout);
    log(
      `check ${path}: code=${result.code} ${ok ? "ok" : "not gh"} ${JSON.stringify(
        (result.stdout || result.stderr || "").trim().slice(0, 90),
      )}`,
    );
    return ok;
  } catch (error) {
    log(`check ${path}: ${textOf(error).slice(0, 180)}`);
    return false;
  }
}

function ghCandidates() {
  const user = home();
  return [
    joinPath(user, ".local", "share", "mise", "shims", "gh"),
    joinPath(user, ".local", "bin", "gh"),
    joinPath(user, ".nix-profile", "bin", "gh"),
    "/opt/homebrew/bin/gh",
    "/usr/local/bin/gh",
    "/usr/bin/gh",
    "/opt/local/bin/gh",
    "/snap/bin/gh",
    "/run/current-system/sw/bin/gh",
  ];
}

/** Windows' PATH lookup helper, for scoop/chocolatey/winget installs. */
async function whereGh() {
  try {
    const result = await exec("where", ["gh"], { timeout: 5_000 });
    if (result.code !== 0) return null;
    for (const line of result.stdout.split(/\r?\n/)) {
      const path = line.trim();
      if (path && (await works(path))) return path;
    }
  } catch {
    // No `where`; fall through.
  }
  return null;
}

/** `mise which gh` works even when the shims directory is not on PATH. */
async function miseGh() {
  const user = home();
  const candidates = [
    joinPath(user, ".local", "bin", "mise"),
    "/opt/homebrew/bin/mise",
    "/usr/local/bin/mise",
    "mise",
  ];
  for (const candidate of [...new Set(candidates)]) {
    try {
      log(`mise: ${candidate}`);
      const result = await exec(candidate, ["which", "gh"], { timeout: 6_000 });
      if (result.code !== 0) {
        log(`mise ${candidate}: code=${result.code} ${textOf(result.stderr).slice(0, 120)}`);
        continue;
      }
      const path = ghPathFrom(result.stdout);
      log(`mise which gh: ${path ?? "(no path)"}`);
      if (path && (await works(path))) return path;
    } catch {
      // Try the next mise location.
    }
  }
  return null;
}

/** Last resort: ask the user's interactive/login shell, where mise is activated. */
async function shellGh() {
  const shells = [
    "/bin/zsh",
    "/bin/bash",
    "/bin/sh",
    "/usr/bin/zsh",
    "/usr/local/bin/zsh",
  ];
  for (const shell of [...new Set(shells)]) {
    for (const flags of [["-ic"], ["-lc"], ["-lic"]]) {
      try {
        log(`shell: ${shell} ${flags.join(" ")}`);
        const result = await exec(shell, [...flags, "command -v gh"], { timeout: 8_000 });
        if (result.code !== 0) {
          log(`shell ${shell} ${flags.join(" ")}: code=${result.code}`);
          continue;
        }
        const path = ghPathFrom(result.stdout);
        log(`shell command -v gh: ${path ?? "(no path)"}`);
        if (path && (await works(path))) return path;
      } catch {
        // Try the next shell or mode.
      }
    }
  }
  return null;
}

/** @returns {Promise<string | null>} "gh", an absolute path, or null. */
async function resolveGh() {
  if (ghExecutable) return ghExecutable;
  if (ghLookup) return ghLookup;
  if (Date.now() - ghMissingAt < GH_MISSING_TTL) return null;

  ghLookup = (async () => {
    log("resolving gh");
    await logEnvironment();
    if (await works("gh")) return (ghExecutable = "gh");
    if (isWindows()) {
      const found = await whereGh();
      if (found) return (ghExecutable = found);
    }
    for (const candidate of ghCandidates()) {
      if (await works(candidate)) return (ghExecutable = candidate);
    }
    const mise = await miseGh();
    if (mise) return (ghExecutable = mise);
    if (!isWindows()) {
      const shell = await shellGh();
      if (shell) return (ghExecutable = shell);
    }
    log("gh not found by any method");
    ghMissingAt = Date.now();
    return null;
  })();

  try {
    const found = await ghLookup;
    log(`resolved gh: ${found ?? "(none)"}`);
    return found;
  } finally {
    ghLookup = null;
  }
}

/**
 * @param {string} cwd
 * @param {string[]} args
 * @param {string | null} on
 * @param {number} timeout
 */
async function git(cwd, args, on, timeout = GIT_TIMEOUT) {
  try {
    return await exec("git", args, { cwd, on, timeout });
  } catch (error) {
    throw new GhError(
      "machine",
      on ? `Could not reach ${on}.` : "Could not run git.",
      textOf(error),
    );
  }
}

/**
 * @param {string} cwd
 * @param {string | null} on
 * @returns {Promise<import("./lib.js").Remote>}
 */
async function resolveRepo(cwd, on) {
  const key = `${on ?? ""}\0${cwd}`;
  const cached = repos.get(key);
  if (cached && Date.now() - cached.at < REPO_TTL) return cached.remote;

  const inside = await git(cwd, ["rev-parse", "--is-inside-work-tree"], on);
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    throw new GhError("not-git", "This folder is not a git repository.", inside.stderr.trim());
  }

  const config = await git(cwd, ["config", "--get-regexp", "^remote\\..*\\.url$"], on);
  if (config.code !== 0) {
    throw new GhError("no-remote", "This repository has no git remote to find GitHub from.", config.stderr.trim());
  }
  const remote = pickRemote(parseRemoteConfig(config.stdout));
  if (!remote) {
    throw new GhError("no-remote", "This repository's remotes do not point at GitHub.", config.stdout.trim());
  }
  repos.set(key, { remote, at: Date.now() });
  return remote;
}

/**
 * The branch HEAD points at in this checkout. Herdr's own branch (panes(),
 * spaces()) can trail a `git checkout` by half a minute, so the panel asks git
 * instead of trusting it. Detached HEAD, and a folder that is not a repository,
 * have no branch to match a PR against.
 * @param {string} cwd
 * @param {string | null} on
 * @returns {Promise<string | null>}
 */
export async function currentBranch(cwd, on) {
  const result = await git(cwd, ["symbolic-ref", "--short", "-q", "HEAD"], on);
  return result.code === 0 ? result.stdout.trim() || null : null;
}

/**
 * Runs gh and hands back its result, whatever it printed. Errors become
 * GhErrors the panel can render.
 * @param {string[]} args
 * @param {{ cwd?: string, timeout?: number, purpose?: "list" | "create" }} [options]
 * @param {boolean} [retried]
 */
async function ghExec(args, options = {}, retried = false) {
  const command = await resolveGh();
  if (!command) {
    throw new GhError(
      "missing-gh",
      "The GitHub CLI (gh) is not installed on this machine, or Herdr cannot find it.",
      "Herdr's PATH does not include mise/asdf/nix shell setup. The mod checked the usual install paths, `mise which gh`, and your login shell. Put gh in ~/.local/bin, or add its directory to the PATH Herdr starts with.",
    );
  }

  log(`gh ${args.slice(0, 5).join(" ")}${args.length > 5 ? " …" : ""}`);
  const started = Date.now();
  let result;
  try {
    // No `on`: this is the entire point. gh and its login live here.
    result = await exec(command, args, {
      cwd: options.cwd,
      timeout: options.timeout ?? GH_TIMEOUT,
    });
    log(`gh exit ${result.code} in ${Date.now() - started}ms`);
  } catch (error) {
    const detail = textOf(error);
    if (!retried && ghExecutable !== "gh" && /no such file|not found|enoent/i.test(detail)) {
      // A version-pinned mise path can disappear after an upgrade: find it again.
      ghExecutable = null;
      return ghExec(args, options, true);
    }
    if (/timed out|timeout/i.test(detail)) {
      throw new GhError("network", "The GitHub CLI timed out.", detail);
    }
    if (/no such file|not found|enoent|failed to start|spawn|executable/i.test(detail)) {
      throw new GhError("missing-gh", "The GitHub CLI (gh) is not installed on this machine.", detail);
    }
    throw new GhError("other", "Could not run the GitHub CLI.", detail);
  }

  if (result.code !== 0) {
    const detail = `${result.stderr ?? ""}\n${result.stdout ?? ""}`.trim();
    log(`gh failed: ${detail.slice(0, 300)}`);
    const kind = classifyGhFailure(detail);
    throw new GhError(kind, ghMessage(kind, options.purpose), detail);
  }
  return result;
}

/**
 * @param {string[]} args
 * @param {{ timeout?: number, cwd?: string, purpose?: "list" | "create" | "issues" }} [options]
 * @returns {Promise<any[]>}
 */
async function gh(args, options = {}) {
  const result = await ghExec(args, options);
  try {
    const value = JSON.parse(result.stdout || "[]");
    if (!Array.isArray(value)) throw new Error("expected a list");
    return value;
  } catch {
    throw new GhError("other", "Could not read GitHub's response.", result.stdout.slice(0, 300));
  }
}

/**
 * @param {string} kind
 * @param {"list" | "create" | "issues"} [purpose]
 */
function ghMessage(kind, purpose = "list") {
  switch (kind) {
    case "auth":
      return "The GitHub CLI is not signed in on this machine.";
    case "rate-limit":
      return "GitHub's API rate limit was reached.";
    case "network":
      return "Could not reach GitHub.";
    case "not-git":
      return "This folder is not a git repository.";
    case "no-remote":
      return "This repository has no GitHub remote.";
    case "issues-disabled":
      return "Issues are disabled on this repository.";
    case "not-pushed":
      return "The branch has to be on GitHub before it can become a pull request.";
    default:
      return purpose === "create"
        ? "Could not create the pull request."
        : purpose === "issues"
          ? "The GitHub CLI could not list issues."
          : "The GitHub CLI could not list pull requests.";
  }
}

/**
 * Open pull requests for the repo, plus the branch's PR (which may be merged or
 * closed) when the open list has no match.
 * @param {import("./lib.js").Remote} remote
 * @param {string | null} branch
 */
async function loadPrRows(remote, branch) {
  const base = ["pr", "list", "--repo", remote.repoArg, "--limit", "100"];
  const open = await gh([...base, "--json", FIELDS.join(","), "--state", "open"], {
    timeout: LIST_TIMEOUT,
  });
  let all = open;
  if (branch && !open.some((pr) => pr?.headRefName === branch)) {
    // The branch's PR may already be merged or closed. Only pay for this call
    // when the open list did not already answer the question.
    all = await gh([...base, "--json", FIELDS_WITHOUT_MERGE.join(","), "--state", "all"]);
  }
  const { pinned, others } = choosePrs(open, all, branch);
  return { pinned, others, openCount: open.length, truncated: open.length >= 100 };
}

/**
 * @param {{ cwd: string | null, on: string | null }} location
 * @param {"both" | "prs" | "issues"} [filter]
 */
async function loadPrsInner(location, filter = "both") {
  if (!location.cwd) {
    throw new GhError("location", "No folder to inspect.", "Open a terminal in a git repository.");
  }
  log(`location: cwd=${location.cwd} on=${location.on ?? "local"} filter=${filter}`);
  const [remote, branch] = await Promise.all([
    resolveRepo(location.cwd, location.on),
    currentBranch(location.cwd, location.on),
  ]);
  log(`repo: ${remote.repoArg} (${remote.host}) branch: ${branch ?? "(detached)"}`);

  const wantPrs = filter !== "issues";
  const wantIssues = filter !== "prs";
  const prs = wantPrs
    ? loadPrRows(remote, branch)
    : Promise.resolve({ pinned: null, others: [], openCount: 0, truncated: false });
  const issueRequest = wantIssues
    ? gh(
        [
          "issue",
          "list",
          "--repo",
          remote.repoArg,
          "--limit",
          "100",
          "--state",
          "open",
          "--json",
          ISSUE_FIELDS.join(","),
        ],
        { timeout: LIST_TIMEOUT, purpose: "issues" },
      )
    : Promise.resolve([]);

  // One list failing should not hide the other: in "both" mode issues degrade
  // to an explanatory note, while the filter that asks for them alone fails.
  const [prsResult, issuesResult] = await Promise.allSettled([prs, issueRequest]);
  if (prsResult.status === "rejected") throw prsResult.reason;
  let issues = [];
  let issuesError = null;
  if (issuesResult.status === "fulfilled") {
    issues = sortIssues(issuesResult.value);
  } else if (wantPrs) {
    const detail = textOf(issuesResult.reason);
    issuesError =
      classifyGhFailure(detail) === "issues-disabled"
        ? "Issues are disabled on this repository."
        : detail.slice(0, 300);
    log(`issues failed: ${detail.slice(0, 300)}`);
  } else {
    throw issuesResult.reason;
  }

  const { pinned, others, openCount, truncated } = prsResult.value;
  return {
    remote,
    branch,
    pinned,
    others,
    openCount,
    truncated,
    issues,
    issueCount: issues.length,
    issuesTruncated: issues.length >= 100,
    issuesError,
    filter,
    at: Date.now(),
    machine: location.on ?? null,
  };
}

const baseBranches = new Map();

/**
 * The repo's default branch, asked once per repo. Failing is fine: the form
 * leaves the base empty and gh picks the default itself.
 * @param {import("./lib.js").Remote} remote
 */
export async function defaultBranch(remote) {
  if (!remote?.repoArg) return null;
  const hit = baseBranches.get(remote.repoArg);
  if (hit && Date.now() - hit.at < REPO_TTL) return hit.name;
  try {
    const result = await ghExec([
      "repo",
      "view",
      remote.repoArg,
      "--json",
      "defaultBranchRef",
      "--jq",
      ".defaultBranchRef.name",
    ]);
    const name = result.stdout.trim();
    if (!name) return null;
    baseBranches.set(remote.repoArg, { name, at: Date.now() });
    return name;
  } catch (error) {
    log(`default branch: ${textOf(error).slice(0, 200)}`);
    return null;
  }
}

/**
 * Creates the pull request with the checkout the panel is looking at, so gh's
 * usual branch/remote rules apply and nothing is guessed from a URL.
 * @param {{ cwd: string, remote: import("./lib.js").Remote, base?: string | null, title: string, body?: string, draft?: boolean }} input
 * @returns {Promise<{ url: string, number: number | null }>}
 */
export async function createPr(input) {
  const args = createPrArgs(input);
  const result = await ghExec(args, { cwd: input.cwd, timeout: 60_000, purpose: "create" });
  const url = createdPrUrl(result.stdout);
  if (!url) {
    throw new GhError(
      "other",
      "GitHub did not return the new pull request.",
      `${result.stdout ?? ""}${result.stderr ?? ""}`.trim().slice(0, 300),
    );
  }
  log(`created ${url}`);
  return { url, number: Number(/\/pull\/(\d+)/.exec(url)?.[1]) || null };
}

export async function loadPrs(location, filter = "both") {
  try {
    return await loadPrsInner(location, filter);
  } finally {
    await saveDiagnostics();
  }
}

/** Opens a URL with the machine's normal browser. @param {string} url */
export async function openExternal(url) {
  const platform = window()?.platform ?? "linux";
  if (platform === "macos") return exec("open", [url]);
  if (platform === "windows") return exec("cmd", ["/c", "start", "", url]);
  return exec("xdg-open", [url]);
}

/** Copies text using the local OS clipboard. @param {string} text */
export async function copyText(text) {
  const platform = window()?.platform ?? "linux";
  if (platform === "macos") {
    const result = await exec("sh", ["-c", 'printf %s "$1" | pbcopy', "sh", text]);
    if (result.code !== 0) throw new GhError("clipboard", "Could not copy to the clipboard.", result.stderr.trim());
    return;
  }
  if (platform === "windows") {
    const result = await exec("powershell.exe", [
      "-NoProfile",
      "-Command",
      "Set-Clipboard -Value $args[0]",
      text,
    ]);
    if (result.code !== 0) throw new GhError("clipboard", "Could not copy to the clipboard.", result.stderr.trim());
    return;
  }

  const attempts = [
    ["sh", ["-c", 'printf %s "$1" | wl-copy', "sh", text]],
    ["sh", ["-c", 'printf %s "$1" | xclip -selection clipboard', "sh", text]],
    ["sh", ["-c", 'printf %s "$1" | xsel --clipboard --input', "sh", text]],
  ];
  for (const [command, args] of attempts) {
    try {
      const result = await exec(command, args);
      if (result.code === 0) return;
    } catch {
      // Try the next clipboard tool.
    }
  }
  throw new GhError("clipboard", "Could not copy to the clipboard.", "Install wl-copy, xclip or xsel.");
}
