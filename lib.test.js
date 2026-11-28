import { describe, expect, test } from "bun:test";
import {
  choosePrs,
  classifyGhFailure,
  createPrArgs,
  createdPrUrl,
  followCheckout,
  ghPathFrom,
  parseRemoteConfig,
  parseRemoteUrl,
  pickRemote,
  prState,
  reviewLabel,
  summarizeChecks,
  timeAgo,
  titleFromBranch,
} from "./lib.js";

describe("parseRemoteUrl", () => {
  test("scp-like ssh", () => {
    expect(parseRemoteUrl("git@github.com:owner/repo.git")).toEqual({
      host: "github.com",
      owner: "owner",
      repo: "repo",
      slug: "owner/repo",
      repoArg: "owner/repo",
      web: "https://github.com/owner/repo",
    });
  });

  test("https and ssh schemes", () => {
    expect(parseRemoteUrl("https://github.com/owner/repo.git")?.slug).toBe("owner/repo");
    expect(parseRemoteUrl("ssh://git@github.com/owner/repo.git")?.slug).toBe("owner/repo");
    expect(parseRemoteUrl("git://github.com/owner/repo")?.host).toBe("github.com");
  });

  test("enterprise hosts keep the host for gh --repo", () => {
    expect(parseRemoteUrl("git@github.example.com:team/repo.git")?.repoArg).toBe(
      "github.example.com/team/repo",
    );
  });

  test("credentials and ports are dropped from the web URL", () => {
    expect(parseRemoteUrl("https://user:token@github.com/owner/repo.git")?.web).toBe(
      "https://github.com/owner/repo",
    );
    expect(parseRemoteUrl("ssh://git@github.com:22/owner/repo.git")?.host).toBe("github.com");
  });

  test("local paths and junk are rejected", () => {
    expect(parseRemoteUrl("/Users/joe/repo")).toBeNull();
    expect(parseRemoteUrl("C:/Users/joe/repo")).toBeNull();
    expect(parseRemoteUrl("file:///Users/joe/repo")).toBeNull();
    expect(parseRemoteUrl("")).toBeNull();
    expect(parseRemoteUrl("github.com/owner")).toBeNull();
  });
});

describe("remote selection", () => {
  test("parses git config output", () => {
    const entries = parseRemoteConfig(
      "remote.origin.url git@github.com:owner/repo.git\nremote.upstream.url https://github.com/up/repo.git\n",
    );
    expect(entries.map((entry) => entry.name)).toEqual(["origin", "upstream"]);
  });

  test("prefers a GitHub origin, then any GitHub remote, then origin", () => {
    const githubOrigin = parseRemoteConfig("remote.origin.url git@github.com:o/r.git")[0];
    expect(pickRemote([githubOrigin])?.slug).toBe("o/r");

    const mirrorOrigin = parseRemoteConfig("remote.origin.url git@gitlab.com:o/r.git")[0];
    const githubUpstream = parseRemoteConfig("remote.upstream.url git@github.com:o/r.git")[0];
    expect(pickRemote([mirrorOrigin, githubUpstream])?.slug).toBe("o/r");

    const enterprise = parseRemoteConfig("remote.origin.url git@git.company.com:o/r.git")[0];
    expect(pickRemote([enterprise])?.host).toBe("git.company.com");
  });
});

describe("checks and reviews", () => {
  test("no checks is null", () => {
    expect(summarizeChecks(null)).toBeNull();
    expect(summarizeChecks([])).toBeNull();
  });

  test("fail wins over pending and pass", () => {
    expect(
      summarizeChecks([
        { status: "IN_PROGRESS" },
        { conclusion: "SUCCESS" },
        { conclusion: "FAILURE" },
      ]),
    ).toBe("fail");
  });

  test("pending and pass", () => {
    expect(summarizeChecks([{ status: "QUEUED" }, { conclusion: "SUCCESS" }])).toBe("pending");
    expect(summarizeChecks([{ conclusion: "SUCCESS" }, { state: "SKIPPED" }])).toBe("pass");
    expect(summarizeChecks([{ state: "PENDING" }])).toBe("pending");
  });

  test("reviews map to display badges", () => {
    expect(reviewLabel("APPROVED")).toEqual({ label: "approved", kind: "pass" });
    expect(reviewLabel("CHANGES_REQUESTED")).toEqual({ label: "changes", kind: "fail" });
    expect(reviewLabel("REVIEW_REQUIRED")).toEqual({ label: "review", kind: "pending" });
    expect(reviewLabel(null)).toBeNull();
  });

  test("PR state distinguishes draft from open", () => {
    expect(prState({ state: "OPEN", isDraft: true })).toBe("draft");
    expect(prState({ state: "OPEN" })).toBe("open");
    expect(prState({ state: "MERGED" })).toBe("merged");
    expect(prState({ state: "CLOSED" })).toBe("closed");
  });
});

describe("choosePrs", () => {
  const open = [
    { number: 3, headRefName: "other", updatedAt: "2026-01-03T00:00:00Z" },
    { number: 2, headRefName: "feature", updatedAt: "2026-01-02T00:00:00Z" },
    { number: 1, headRefName: "older", updatedAt: "2026-01-01T00:00:00Z" },
  ];

  test("pins the open PR for the branch", () => {
    const result = choosePrs(open, open, "feature");
    expect(result.pinned?.number).toBe(2);
    expect(result.others.map((pr) => pr.number)).toEqual([3, 1]);
  });

  test("falls back to a merged/closed branch PR", () => {
    const closed = { number: 9, headRefName: "feature", state: "MERGED" };
    const result = choosePrs(open, [closed, ...open], "feature");
    expect(result.pinned?.number).toBe(2);
  });

  test("uses the closed one when no open match exists", () => {
    const closed = {
      number: 9,
      headRefName: "gone",
      state: "MERGED",
      updatedAt: "2025-12-01T00:00:00Z",
    };
    const result = choosePrs(open, [closed, ...open], "gone");
    expect(result.pinned?.number).toBe(9);
    expect(result.others.map((pr) => pr.number)).toEqual([3, 2, 1]);
  });

  test("no branch means no pinned row", () => {
    expect(choosePrs(open, open, null).pinned).toBeNull();
  });
});

describe("labels and paths", () => {
  test("timeAgo rounds sensibly", () => {
    const now = Date.parse("2026-01-10T12:00:00Z");
    expect(timeAgo("2026-01-10T11:59:50Z", now)).toBe("now");
    expect(timeAgo("2026-01-10T11:55:00Z", now)).toBe("5m");
    expect(timeAgo("2026-01-10T09:00:00Z", now)).toBe("3h");
    expect(timeAgo("2026-01-05T12:00:00Z", now)).toBe("5d");
    expect(timeAgo("not a date", now)).toBe("");
  });

  test("ghPathFrom ignores shell rc noise and finds absolute paths", () => {
    expect(
      ghPathFrom(
        "some rc output\n(eval):1: can't change option: zle\n/Users/joe/.local/share/mise/installs/gh/2.103.3/bin/gh\n",
      ),
    ).toBe("/Users/joe/.local/share/mise/installs/gh/2.103.3/bin/gh");
    expect(ghPathFrom("gh: aliased to echo hi")).toBeNull();
    expect(ghPathFrom("C:\\tools\\gh.exe")).toBe("C:\\tools\\gh.exe");
    expect(ghPathFrom("")).toBeNull();
  });

  test("gh failure text maps to actionable kinds", () => {
    expect(classifyGhFailure("To get started with GitHub CLI, please run: gh auth login")).toBe(
      "auth",
    );
    expect(classifyGhFailure("API rate limit exceeded")).toBe("rate-limit");
    expect(classifyGhFailure("dial tcp: lookup github.com: no such host")).toBe("network");
    expect(classifyGhFailure("fatal: not a git repository")).toBe("not-git");
    expect(classifyGhFailure("none of the git remotes configured for this repository")).toBe(
      "no-remote",
    );
    expect(classifyGhFailure("You must first push the current branch to a remote")).toBe(
      "not-pushed",
    );
    expect(classifyGhFailure("something else")).toBe("other");
  });
});

describe("creating a pull request", () => {
  const remote = parseRemoteUrl("git@github.com:owner/repo.git");

  test("titleFromBranch uses the last path part", () => {
    expect(titleFromBranch("feat/create_pr")).toBe("Create pr");
    expect(titleFromBranch("fix-typo")).toBe("Fix typo");
    expect(titleFromBranch("HEAD")).toBe("");
    expect(titleFromBranch("")).toBe("");
  });

  test("createPrArgs is non-interactive and leaves the head to the checkout", () => {
    expect(
      createPrArgs({ remote, base: "main", title: "  Add the thing  ", body: "Why" }),
    ).toEqual([
      "pr",
      "create",
      "--repo",
      "owner/repo",
      "--base",
      "main",
      "--title",
      "Add the thing",
      "--body",
      "Why",
    ]);
    expect(createPrArgs({ remote, title: "T", draft: true })).toContain("--draft");
    expect(createPrArgs({ remote, title: "T" })).not.toContain("--head");
    expect(createPrArgs({ title: "T" })).not.toContain("--repo");
  });

  test("createdPrUrl reads gh's output", () => {
    expect(createdPrUrl("https://github.com/owner/repo/pull/12\n")).toBe(
      "https://github.com/owner/repo/pull/12",
    );
    expect(createdPrUrl("Creating pull request for feature into main\n")).toBeNull();
  });
});

describe("followCheckout", () => {
  const space = { id: "s1", folder: "/start", machine: null, branch: "start-branch" };
  const pane = (over) => ({
    pane: "p1",
    terminal: "t1",
    tab: "tab1",
    cwd: "/repo",
    branch: "feat/x",
    ...over,
  });
  const focusedTerminal = (over = {}) => ({
    space: "s1",
    tab: "tab1",
    pane: "p1",
    terminal: "t1",
    cwd: "/repo",
    ...over,
  });

  test("follows the focused terminal's folder, branch and machine", () => {
    expect(followCheckout({ space, focused: focusedTerminal(), panes: [pane()] })).toEqual({
      space: "s1",
      tab: "tab1",
      terminal: "t1",
      cwd: "/repo",
      on: null,
      branch: "feat/x",
    });
  });

  test("a layout terminal block has no pane: its branch comes from that terminal", () => {
    const focused = focusedTerminal({ pane: null, terminal: "t2", cwd: "/worktree" });
    const panes = [
      // The terminal this space shows first is another one, and another branch.
      pane({ pane: "p1", terminal: "t1", tab: "tab1", branch: "main" }),
      pane({ pane: "p2", terminal: "t2", tab: "tab1", cwd: "/worktree", branch: "fix/y" }),
    ];
    expect(followCheckout({ space, focused, panes })).toEqual({
      space: "s1",
      tab: "tab1",
      terminal: "t2",
      cwd: "/worktree",
      on: null,
      branch: "fix/y",
    });
  });

  test("a remote terminal's machine comes from its address, else the space's", () => {
    const remote = focusedTerminal({ terminal: "vps/t7" });
    const remotePane = pane({ terminal: "vps/t7" });
    expect(followCheckout({ space, focused: remote, panes: [remotePane] }).on).toBe("vps");
    const onVps = { ...space, machine: "vps" };
    expect(followCheckout({ space: onVps, focused: focusedTerminal(), panes: [pane()] }).on).toBe(
      "vps",
    );
  });

  test("a focused mod pane keeps the terminal the panel was on", () => {
    const seen = {
      space: "s1",
      tab: "tab1",
      terminal: "t1",
      cwd: "/repo",
      on: null,
      branch: "feat/x",
    };
    const focused = { space: "s1", tab: "tab1", pane: "mod1", terminal: null, cwd: null };
    const panes = [pane(), { pane: "mod1", mod: "gh-prs", tab: "tab1", cwd: null, branch: null }];
    expect(followCheckout({ space, focused, panes, seen })).toBe(seen);
  });

  test("without a terminal yet, a mod follows its tab's first terminal", () => {
    const focused = { space: "s1", tab: "tab2", pane: "mod1", terminal: null, cwd: null };
    const panes = [
      pane({ pane: "p1", terminal: "t1", tab: "tab1", branch: "main" }),
      pane({ pane: "p2", terminal: "t2", tab: "tab2", branch: "fix/y" }),
      { pane: "mod1", mod: "gh-prs", tab: "tab2", cwd: null, branch: null },
    ];
    expect(followCheckout({ space, focused, panes })).toEqual({
      space: "s1",
      tab: "tab2",
      terminal: "t2",
      cwd: "/repo",
      on: null,
      branch: "fix/y",
    });
  });

  test("a seen terminal in another tab does not answer for this one", () => {
    const seen = {
      space: "s1",
      tab: "tab1",
      terminal: "t1",
      cwd: "/repo",
      on: null,
      branch: "feat/x",
    };
    const focused = { space: "s1", tab: "tab2", pane: null, terminal: null, cwd: null };
    const panes = [pane({ pane: "p2", terminal: "t2", tab: "tab2", branch: "fix/y" })];
    expect(followCheckout({ space, focused, panes, seen }).branch).toBe("fix/y");
  });

  test("with no terminal and no tab, falls back to the space's folder", () => {
    expect(followCheckout({ space, focused: null, panes: [] })).toEqual({
      space: "s1",
      tab: null,
      terminal: null,
      cwd: "/start",
      on: null,
      branch: null,
    });
  });
});
