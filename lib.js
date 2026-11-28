// Pure helpers for the GitHub pull request panel. No Herdr imports here so
// these stay testable with `bun test`.

/**
 * @typedef {{ host: string, owner: string, repo: string, slug: string, repoArg: string, web: string }} Remote
 * @typedef {{ name: string, url: string, remote: Remote }} RemoteEntry
 * @typedef {{ label: string, kind: "pass" | "fail" | "pending" }} Review
 * @typedef {{ space: string | null, tab: string | null, terminal: string | null, cwd: string | null, on: string | null, branch: string | null }} Checkout
 */

/** "vps/t7" is a terminal on vps; "t7" is one on this machine. */
function machineOf(terminal) {
  const value = String(terminal ?? "");
  const slash = value.indexOf("/");
  return slash > 0 ? value.slice(0, slash) : null;
}

/**
 * A checkout, read from the pane that shows a terminal. Herdr keeps the folder
 * and branch live there, so the panel follows a `git checkout` without asking
 * git, and a remote space's branch costs nothing.
 * @param {any} pane
 * @param {any} focused
 * @param {any} space
 * @param {any[]} panes
 * @returns {Checkout}
 */
function checkoutOf(pane, focused, space, panes, terminal) {
  return {
    space: focused?.space ?? space?.id ?? null,
    tab: pane?.tab ?? focused?.tab ?? null,
    terminal,
    cwd: pane?.cwd ?? focused?.cwd ?? space?.folder ?? null,
    on: machineOf(terminal) ?? space?.machine ?? null,
    branch: pane?.branch ?? panes.find((p) => p.terminal === terminal)?.branch ?? null,
  };
}

/**
 * The checkout the panel follows: the focused terminal's folder, machine and
 * branch. A panel with the keyboard is not a terminal, so it keeps following
 * the terminal it was on (same space and tab), then that tab's first terminal,
 * then the space's folder — never another terminal's branch.
 *
 * Herdr reports a focused layout terminal block with no pane, so the branch
 * comes from the pane showing that terminal instead of the space's first one.
 * @param {{ space?: any, focused?: any, panes?: any[], seen?: Checkout | null }} [input]
 * @returns {Checkout}
 */
export function followCheckout({ space = null, focused = null, panes = [], seen = null } = {}) {
  const list = Array.isArray(panes) ? panes : [];
  const pane = focused?.pane ? list.find((p) => p.pane === focused.pane) ?? null : null;
  // A mod pane (the panel itself, Files) has no terminal of its own to follow.
  const terminal = pane?.terminal ?? focused?.terminal ?? null;
  if (terminal) return checkoutOf(pane, focused, space, list, terminal);

  const samePlace =
    (!focused?.space || seen?.space === focused.space) &&
    (!focused?.tab || seen?.tab === focused.tab);
  if (seen?.cwd && samePlace) return seen;

  // A tab whose only pane is a mod still has the tab's terminals to follow.
  const inTab = focused?.tab ? list.find((p) => p.terminal && p.tab === focused.tab) : null;
  if (inTab) return checkoutOf(inTab, focused, space, list, inTab.terminal);

  return {
    space: focused?.space ?? space?.id ?? null,
    tab: focused?.tab ?? null,
    terminal: null,
    cwd: space?.folder ?? null,
    on: space?.machine ?? null,
    branch: null,
  };
}

/** The web host used by the GitHub CLI for `--repo`. github.com takes owner/repo;
 *  every other host is HOST/OWNER/REPO. */
const isGitHubDotCom = (host) => host.toLowerCase() === "github.com";

/**
 * Reads a git remote URL into the parts GitHub needs. Returns null for local
 * paths and anything that is not a remote.
 * @param {unknown} raw
 * @returns {Remote | null}
 */
export function parseRemoteUrl(raw) {
  if (typeof raw !== "string") return null;
  let value = raw.trim();
  if (!value) return null;
  if (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith("/") || value.startsWith("./") || value.startsWith("../")) return null;
  value = value.replace(/^git\+/, "");

  let host = "";
  let path = "";
  const url = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/]+)\/(.+)$/.exec(value);
  if (url) {
    const scheme = url[1].toLowerCase();
    if (!["http", "https", "ssh", "git", "git+ssh", "ssh+git"].includes(scheme)) return null;
    const authority = url[2];
    const at = authority.lastIndexOf("@");
    host = at >= 0 ? authority.slice(at + 1) : authority;
    path = url[3];
  } else {
    // A scheme we do not understand (file://, svn://) is not a git remote.
    if (value.includes("://")) return null;
    // scp-like: [user@]host:owner/repo.git
    const scp = /^(?:[^@/:]+@)?([^/:]+):(.+)$/.exec(value);
    if (!scp) return null;
    host = scp[1];
    path = scp[2];
  }

  host = host.replace(/^\[|\]$/g, "").replace(/:\d+$/, "");
  path = path.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  const parts = path.split("/").filter(Boolean);
  if (!host || parts.length < 2) return null;
  const owner = parts[0];
  const repo = parts[1];
  if (!owner || !repo) return null;
  const slug = `${owner}/${repo}`;
  return {
    host,
    owner,
    repo,
    slug,
    repoArg: isGitHubDotCom(host) ? slug : `${host}/${slug}`,
    web: `https://${host}/${slug}`,
  };
}

/**
 * Parses the output of `git config --get-regexp '^remote\\..*\\.url$'`.
 * @param {unknown} text
 * @returns {RemoteEntry[]}
 */
export function parseRemoteConfig(text) {
  /** @type {RemoteEntry[]} */
  const entries = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const match = /^remote\.(.+)\.url\s+(.+)$/.exec(line.trim());
    if (!match) continue;
    const remote = parseRemoteUrl(match[2]);
    if (remote) entries.push({ name: match[1], url: match[2].trim(), remote });
  }
  return entries;
}

/**
 * Picks the remote most likely to be GitHub. Origin wins when it already looks
 * like GitHub; otherwise a GitHub-looking remote beats a mirror named origin.
 * @param {RemoteEntry[]} entries
 * @returns {Remote | null}
 */
export function pickRemote(entries) {
  if (!entries.length) return null;
  const origin = entries.find((entry) => entry.name === "origin") ?? null;
  const upstream = entries.find((entry) => entry.name === "upstream") ?? null;
  const looksGitHub = (entry) => /github/i.test(entry.remote.host);
  if (origin && looksGitHub(origin)) return origin.remote;
  const github = entries.find(looksGitHub);
  if (github) return github.remote;
  if (origin) return origin.remote;
  if (upstream) return upstream.remote;
  return entries[0].remote;
}

/** "fail" if anything failed, "pending" if anything is still running, else "pass". */
/**
 * @param {unknown} rollup
 * @returns {"pass" | "fail" | "pending" | null}
 */
export function summarizeChecks(rollup) {
  const items = Array.isArray(rollup) ? rollup : [];
  if (!items.length) return null;
  const fail = new Set([
    "FAILURE",
    "FAILED",
    "CANCELLED",
    "CANCELED",
    "TIMED_OUT",
    "ACTION_REQUIRED",
    "ERROR",
    "STARTUP_FAILURE",
  ]);
  const pending = new Set([
    "PENDING",
    "QUEUED",
    "IN_PROGRESS",
    "WAITING",
    "REQUESTED",
    "EXPECTED",
  ]);
  let state = "pass";
  for (const item of items) {
    const raw = item?.conclusion ?? item?.state ?? item?.status ?? "";
    const value = String(raw).toUpperCase();
    if (fail.has(value)) return "fail";
    if (!value || pending.has(value)) state = "pending";
  }
  return state;
}

/**
 * @param {unknown} decision
 * @returns {Review | null}
 */
export function reviewLabel(decision) {
  switch (String(decision ?? "").toUpperCase()) {
    case "APPROVED":
      return { label: "approved", kind: "pass" };
    case "CHANGES_REQUESTED":
      return { label: "changes", kind: "fail" };
    case "REVIEW_REQUIRED":
      return { label: "review", kind: "pending" };
    default:
      return null;
  }
}

/**
 * @param {any} pr
 * @returns {"open" | "draft" | "merged" | "closed"}
 */
export function prState(pr) {
  if (pr?.state === "MERGED") return "merged";
  if (pr?.state === "CLOSED") return "closed";
  if (pr?.isDraft) return "draft";
  return "open";
}

const updatedAt = (pr) => Date.parse(pr?.updatedAt ?? "") || 0;
const number = (pr) => Number(pr?.number) || 0;
const newestFirst = (a, b) => updatedAt(b) - updatedAt(a) || number(b) - number(a);

/**
 * Splits the open list into the PR for this branch (if any) and everything
 * else. An open branch PR wins; a merged/closed one is used only when there is
 * no open PR for the branch.
 * @param {any[]} open
 * @param {any[]} all
 * @param {string | null} branch
 */
export function choosePrs(open, all, branch) {
  const openList = Array.isArray(open) ? open : [];
  const allList = Array.isArray(all) ? all : openList;
  /** @type {any | null} */
  let pinned = null;
  if (branch) {
    const matches = (list) => list.filter((pr) => pr?.headRefName === branch).sort(newestFirst);
    pinned = matches(openList)[0] ?? matches(allList)[0] ?? null;
  }
  return {
    pinned,
    others: openList.filter((pr) => pr !== pinned).sort(newestFirst),
  };
}

/**
 * @param {string | number | null | undefined} value
 * @param {number} now
 */
export function timeAgo(value, now = Date.now()) {
  const then = typeof value === "number" ? value : Date.parse(String(value ?? ""));
  if (!Number.isFinite(then)) return "";
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 45) return "now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d`;
  const months = Math.round(days / 30);
  if (months < 12) return `${months}mo`;
  return `${Math.round(months / 12)}y`;
}

/**
 * A starting title from the branch name: `feat/create-pr` → `Create pr`.
 * Empty for a detached HEAD or an unnamed branch.
 * @param {unknown} branch
 */
export function titleFromBranch(branch) {
  const raw = String(branch ?? "").trim();
  if (!raw || raw === "HEAD") return "";
  const tail = raw.split("/").filter(Boolean).pop() ?? "";
  const words = tail.replace(/[-_.]+/g, " ").replace(/\s+/g, " ").trim();
  if (!words) return "";
  return words[0].toUpperCase() + words.slice(1);
}

/**
 * Arguments for a non-interactive `gh pr create`. The head branch is left out
 * on purpose: gh reads it from the checkout, which is also what lets it find
 * the right head repo for a fork.
 * @param {{ remote?: Remote | null, base?: string | null, title: string, body?: string, draft?: boolean }} input
 * @returns {string[]}
 */
export function createPrArgs({ remote, base, title, body = "", draft = false }) {
  const args = ["pr", "create"];
  if (remote?.repoArg) args.push("--repo", remote.repoArg);
  if (base) args.push("--base", base);
  args.push("--title", String(title ?? "").trim(), "--body", String(body ?? ""));
  if (draft) args.push("--draft");
  return args;
}

/**
 * The pull request URL gh prints after creating one.
 * @param {unknown} text
 */
export function createdPrUrl(text) {
  const match = /https?:\/\/\S+?\/pull\/(\d+)/.exec(String(text ?? ""));
  return match ? match[0] : null;
}

/**
 * Pulls a gh executable path out of `command -v gh` or `mise which gh`
 * output. Shell rc files often print their own lines too, so take the last
 * absolute-looking line and let the caller verify it really runs.
 * @param {unknown} text
 */
export function ghPathFrom(text) {
  const lines = String(text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line.startsWith("/") || /^[A-Za-z]:[\\/]/.test(line)) return line;
  }
  return null;
}

/**
 * @param {unknown} text
 * @returns {"auth" | "rate-limit" | "network" | "not-git" | "no-remote" | "not-pushed" | "other"}
 */
export function classifyGhFailure(text) {
  const value = String(text ?? "").toLowerCase();
  if (
    /gh auth login|not logged in|not logged into|authentication required|bad credentials|http 401|requires authentication|token.*invalid|authentication failed/.test(
      value,
    )
  )
    return "auth";
  if (/rate limit|api rate limit exceeded|secondary rate/.test(value)) return "rate-limit";
  if (
    /could not resolve host|dial tcp|connection refused|network is unreachable|timeout|timed out|tls handshake|no such host/.test(
      value,
    )
  )
    return "network";
  if (/not a git repository/.test(value)) return "not-git";
  if (
    /must first push|not (?:been )?pushed|no commits between|head sha can't be blank|does not have any commits yet|no upstream branch/.test(
      value,
    )
  )
    return "not-pushed";
  if (/no git remotes|none of the git remotes|could not determine.*repo|unable to determine.*repo/.test(value)) return "no-remote";
  return "other";
}
