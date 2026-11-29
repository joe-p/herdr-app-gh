// GitHub pull requests for the active repo and branch.
//
// The panel follows the focused terminal (like the Changes panel): its cwd,
// machine and branch. It reads the repo's remote with git on that machine,
// then asks gh for PRs on THIS machine, so GitHub auth only ever lives locally.
//
// Opens from the right-side panel (layout block id "gh-prs", toggled with
// layout.toggle) or as a popup from the command palette (mod.open).

import { View, div, svg } from "gpui-kit";
import {
  v_flex,
  h_flex,
  Input,
  InputState,
  Textarea,
  TextareaState,
} from "gpui-base";
import {
  checking,
  closeOverlay,
  focused,
  home,
  layout,
  notify,
  panes,
  props,
  run,
  spaces,
  theme,
  window,
} from "herdr";
import {
  copyText,
  createPr,
  currentBranch,
  defaultBranch,
  diagnostics,
  loadPrs,
  note,
  openExternal,
} from "./gh.js";
import {
  checkCounts,
  followCheckout,
  issueLabels,
  issueState,
  mergeStatus,
  normalizeFilter,
  prState,
  summarizeChecks,
  timeAgo,
  titleFromBranch,
} from "./lib.js";

const MOD = "gh-prs";
const CACHE_MS = 60_000;
const POLL_MS = 60_000;
/** The list filter is remembered across restarts in the mod's localStorage. */
const FILTER_KEY = "gh-prs-filter";
const FILTERS = [
  { value: "both", label: "Both" },
  { value: "prs", label: "PRs" },
  { value: "issues", label: "Issues" },
];
// Herdr's own branch trails a `git checkout`, so the panel reads HEAD itself.
// Locally that is a few milliseconds; over ssh it is a round trip.
const BRANCH_MS = 2_000;
const REMOTE_BRANCH_MS = 30_000;

/** Shared by the panel copy and the palette popup copy. */
const cache = new Map();

const message = (error) => String(error?.message ?? error ?? "Something went wrong.");

/** The saved filter, or both when it is missing or unrecognized. */
function readFilter() {
  try {
    return normalizeFilter(localStorage.getItem(FILTER_KEY));
  } catch {
    return "both";
  }
}

/** The last terminal the panel followed, shared by the panel and the palette
 *  copy: a panel with the keyboard keeps showing what it was showing. */
let seen = null;

/** The folder and machine the focused terminal is looking at. */
function location() {
  const active = focused();
  const all = spaces();
  const space = all.find((s) => s.id === active?.space) ?? all.find((s) => s.active) ?? null;
  const next = followCheckout({ space, focused: active, panes: panes(), seen });
  if (next.terminal) seen = next;
  return { cwd: next.cwd, on: next.on };
}

/** The branch is not part of this: it changes in place (a checkout) and the
 *  branch poll reloads what it shows. */
const locationKey = (loc) => JSON.stringify([loc.on ?? null, loc.cwd ?? null]);

/** Each filter keeps its own list for a location. */
const keyFor = (context, filter) => `${context.key}\0${filter}`;

function findMod(node, name) {
  if (!node || typeof node !== "object") return null;
  if (node.content?.mod === name) return node;
  for (const child of node.children ?? []) {
    const found = findMod(child, name);
    if (found) return found;
  }
  return null;
}

/** The pinned row and open list are one sequence for time labels, not navigation. */
function stateColor(t, state) {
  switch (state) {
    case "open":
      return t.done;
    case "draft":
      return t.dim;
    case "merged":
      return t.ansi5;
    case "closed":
      return t.blocked;
    default:
      return t.muted;
  }
}

function chip(t, label, color) {
  return div()
    .px(4)
    .py(1)
    .rounded(4)
    .text_size(9.5)
    .text_color(color)
    .bg(color + "1f")
    .child(label);
}

function checksTooltip(state, counts) {
  if (!counts?.total) return null;
  if (state === "fail") return `${counts.failed} of ${counts.total} checks failing`;
  if (state === "pending") return `${counts.pending} of ${counts.total} checks still running`;
  return `${counts.total} checks passing`;
}

function checkBadge(t, state, counts) {
  const glyph = state === "pass" ? "✓" : state === "fail" ? "✕" : "●";
  const color = state === "pass" ? t.done : state === "fail" ? t.blocked : t.working;
  const detail = checksTooltip(state, counts);
  return div()
    .flex_none()
    .text_size(11)
    .text_color(color)
    .when(Boolean(detail), (el) => el.tooltip(detail))
    .child(glyph);
}

/** GitHub's verdict on merging this pull request, explained on hover. */
function mergeBadge(t, merge) {
  const color = merge.kind === "pass" ? t.done : merge.kind === "fail" ? t.blocked : t.working;
  return chip(t, merge.label, color).tooltip(merge.detail);
}

/** A small borderless button for the header. */
function iconButton(t, id, glyph, on) {
  return h_flex()
    .id(id)
    .size(24)
    .flex_none()
    .items_center()
    .justify_center()
    .rounded(6)
    .cursor_pointer()
    .text_size(14)
    .text_color(t.muted)
    .hover((s) => s.bg(t.hover).text_color(t.foreground))
    .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
    .on_click(on)
    .child(glyph);
}

/** A quiet button beside a primary one. */
function plainButton(t, id, label, on) {
  return h_flex()
    .id(id)
    .h(26)
    .flex_none()
    .px(9)
    .items_center()
    .rounded(6)
    .cursor_pointer()
    .text_size(11)
    .text_color(t.muted)
    .hover((s) => s.bg(t.hover).text_color(t.foreground))
    .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
    .on_click(on)
    .child(label);
}

/** A primary button that explains, on hover, why it does nothing. */
function disabledButton(t, id, label, reason) {
  return h_flex()
    .id(id)
    .h(26)
    .flex_none()
    .px(9)
    .items_center()
    .rounded(6)
    .text_size(11)
    .bg(t.raised)
    .text_color(t.dim)
    .tooltip(reason)
    .child(label);
}

function textButton(t, id, label, on) {
  return h_flex()
    .id(id)
    .h(26)
    .flex_none()
    .px(9)
    .gap(5)
    .items_center()
    .rounded(6)
    .cursor_pointer()
    .text_size(11)
    .bg(t.solid)
    .text_color(t.solid_foreground)
    .hover((s) => s.opacity(0.9))
    .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
    .on_click(on)
    .child(label);
}

export default class PullRequests extends View {
  init(_props, cx) {
    this.context = this.contextNow();
    this.data = null;
    this.dataKey = null;
    this.error = null;
    this.loading = false;
    this.loadingKey = null;
    this.request = 0;
    this.active = window()?.visible !== false;
    this.wasShown = this.shown();
    this.retryAt = 0;
    this.branchAt = 0;
    this.branchPoll = false;
    this.debug = false;
    this.form = null;
    this.filter = readFilter();
    if (checking()) return;
    note("panel init: gh-prs diagnostics build 4");
    this.refresh(cx);
    cx.timer.every(1000, (cx) => this.tick(cx));
  }

  contextNow() {
    const loc = location();
    return { ...loc, key: locationKey(loc) };
  }

  /** Cache entries are per location and per filter: asking for issues alone
   *  does not have to carry the pull request list around. */
  cacheKey(context) {
    return keyFor(context, this.filter);
  }

  /** A branch change or a new PR invalidates every filter's copy, not just the
   *  one that happens to be showing. */
  invalidate(context) {
    for (const { value } of FILTERS) cache.delete(keyFor(context, value));
  }

  /** The panel's title follows what it is listing. */
  heading() {
    if (this.filter === "issues") return "Issues";
    if (this.filter === "prs") return "Pull requests";
    return "Issues & PRs";
  }

  /** Shown when the panel's layout block is visible, or whenever this is an overlay. */
  shown() {
    if (props()?.overlay) return true;
    const node = findMod(layout(), MOD);
    return node ? !node.hidden : true;
  }

  canDismiss() {
    return Boolean(props()?.overlay) || Boolean(findMod(layout(), MOD)?.id);
  }

  dismiss() {
    const overlay = props()?.overlay;
    if (overlay) {
      closeOverlay(overlay);
      return;
    }
    const node = findMod(layout(), MOD);
    if (node?.id) run("layout.toggle", { id: node.id });
  }

  refresh(cx, force = false) {
    if (checking()) return;
    if (!force && (!this.shown() || Date.now() < this.retryAt)) return;
    const context = this.context ?? this.contextNow();
    if (!context.cwd) {
      this.loading = false;
      this.error = {
        kind: "location",
        message: "No folder to inspect.",
        detail: "Open a terminal in a git repository.",
      };
      this.data = null;
      this.dataKey = null;
      return;
    }

    const key = this.cacheKey(context);
    const filter = this.filter;
    const hit = cache.get(key);
    if (!force && hit && Date.now() - hit.at < CACHE_MS) {
      this.data = hit.data;
      this.dataKey = key;
      this.error = null;
      this.loading = false;
      return;
    }
    if (this.loading && this.loadingKey === key && !force) return;

    this.loading = true;
    this.loadingKey = key;
    const id = ++this.request;
    cx.spawn(async (cx) => {
      let data = null;
      let error = null;
      try {
        data = await loadPrs(context, filter);
      } catch (err) {
        error = {
          kind: err?.kind ?? "other",
          message: err?.message ?? String(err),
          detail: err?.detail ?? "",
        };
      }
      if (id !== this.request) return;
      this.loading = false;
      if (data) {
        cache.set(key, { data, at: Date.now() });
        this.data = data;
        this.dataKey = key;
        this.error = null;
        this.retryAt = 0;
      } else {
        this.error = error;
        this.retryAt = Date.now() + 30_000;
        const old = cache.get(key);
        if (old) {
          this.data = old.data;
          this.dataKey = key;
        } else {
          this.data = null;
          this.dataKey = null;
        }
      }
      cx.notify();
    });
  }

  /** Switches what the list shows and reloads it if that view is not cached. */
  setFilter(filter, cx) {
    const next = normalizeFilter(filter);
    if (next === this.filter) return;
    this.filter = next;
    try {
      localStorage.setItem(FILTER_KEY, next);
    } catch {
      // The choice lasts for this window only.
    }
    // A response for the old filter must not land in the new list.
    this.request++;
    this.loading = false;
    this.error = null;
    this.data = null;
    this.dataKey = null;
    this.closeForm();

    const context = this.context ?? this.contextNow();
    this.context = context;
    const key = this.cacheKey(context);
    const hit = cache.get(key);
    if (hit) {
      this.data = hit.data;
      this.dataKey = key;
      this.retryAt = 0;
    } else {
      this.refresh(cx, true);
    }
    cx.notify();
  }

  tick(cx) {
    const shown = this.shown();
    const wasShown = this.wasShown;
    this.wasShown = shown;

    const next = this.contextNow();
    if (!this.context || next.key !== this.context.key) {
      this.context = next;
      // A half-written pull request belongs to the branch it was started on.
      this.closeForm();
      // A checkout may have happened while the panel was elsewhere.
      this.branchAt = 0;
      const key = this.cacheKey(next);
      const hit = cache.get(key);
      if (hit) {
        this.data = hit.data;
        this.dataKey = key;
        this.error = null;
      } else if (this.dataKey !== key) {
        this.data = null;
        this.dataKey = null;
        this.error = null;
      }
      if (shown) this.refresh(cx);
      return;
    }

    const visible = window()?.visible !== false;
    const wasActive = this.active;
    this.active = visible;
    if (!visible || !shown || this.loading || Date.now() < this.retryAt) return;

    this.pollBranch(cx);

    const age = Date.now() - (this.data?.at ?? 0);
    if (age >= POLL_MS || ((!wasActive || !wasShown) && age > 10_000)) this.refresh(cx);
  }

  /** Herdr's own branch (panes(), spaces()) trails a `git checkout` by up to
   *  half a minute, so read HEAD here and reload when it moved. This is what
   *  makes the panel follow a checkout while it is sitting open. */
  pollBranch(cx) {
    if (this.branchPoll || this.loading) return;
    const context = this.context;
    if (!context?.cwd) return;
    const interval = context.on ? REMOTE_BRANCH_MS : BRANCH_MS;
    if (Date.now() - this.branchAt < interval) return;
    this.branchPoll = true;
    this.branchAt = Date.now();
    cx.spawn(async (cx) => {
      let branch = null;
      let failed = false;
      try {
        branch = await currentBranch(context.cwd, context.on);
      } catch {
        failed = true;
      }
      this.branchPoll = false;
      if (failed) {
        // Out of reach: keep what is shown and ask again at the slower pace.
        this.branchAt = Date.now() + REMOTE_BRANCH_MS;
        return;
      }
      const same = this.context?.cwd === context.cwd && this.context?.on === context.on;
      if (!same || branch === (this.data?.branch ?? null)) return;
      this.closeForm(cx);
      this.invalidate(context);
      this.refresh(cx, true);
      cx.notify();
    });
  }

  async openPr(pr) {
    const url =
      pr?.url ||
      (this.data?.remote?.web && pr?.number ? `${this.data.remote.web}/pull/${pr.number}` : null);
    if (!url) return;
    try {
      await openExternal(url);
    } catch (error) {
      notify({ title: "Could not open pull request", body: message(error), level: "error" });
    }
  }

  async copyPr(pr) {
    if (!pr?.url) return;
    try {
      await copyText(pr.url);
      notify({
        title: "Copied pull request link",
        body: `#${pr.number} ${pr.title ?? ""}`.trim(),
        level: "success",
        timeout: 2200,
      });
    } catch (error) {
      notify({ title: "Could not copy link", body: message(error), level: "error" });
    }
  }

  async openIssue(issue) {
    const url =
      issue?.url ||
      (this.data?.remote?.web && issue?.number
        ? `${this.data.remote.web}/issues/${issue.number}`
        : null);
    if (!url) return;
    try {
      await openExternal(url);
    } catch (error) {
      notify({ title: "Could not open issue", body: message(error), level: "error" });
    }
  }

  async copyIssue(issue) {
    if (!issue?.url) return;
    try {
      await copyText(issue.url);
      notify({
        title: "Copied issue link",
        body: `#${issue.number} ${issue.title ?? ""}`.trim(),
        level: "success",
        timeout: 2200,
      });
    } catch (error) {
      notify({ title: "Could not copy link", body: message(error), level: "error" });
    }
  }

  /** Why the branch cannot become a pull request from here, or null. */
  createBlocker() {
    if (!this.data) return "Nothing loaded yet.";
    if (!this.data.branch) return "This checkout is not on a branch.";
    if (this.data.machine)
      return `gh creates pull requests from a checkout on this machine. This repo lives on ${this.data.machine}, so push the branch there and open the pull request on GitHub.`;
    return null;
  }

  /**
   * The form owns retained input state, so it is built here — never in render.
   * Base starts at the branch PR's base, else the repo's default branch.
   */
  openForm(cx) {
    if (this.form || this.createBlocker()) return;
    const data = this.data;
    const cwd = location().cwd;
    if (!cwd) return;
    const base = data.pinned?.baseRefName ?? "";
    const form = {
      cwd,
      branch: data.branch,
      remote: data.remote,
      base,
      draft: false,
      busy: false,
      error: null,
      loadingBase: !base,
      title: InputState.new({ value: titleFromBranch(data.branch), placeholder: "Pull request title" }),
      baseField: InputState.new({ value: base, placeholder: "base branch" }),
      body: TextareaState.new({ placeholder: "What changed, and why (optional)", rows: 6 }),
    };
    form.title.on("submit", (_event, _cx) => form.body.focus());
    form.baseField.on("submit", (_event, _cx) => form.body.focus());
    form.baseField.on("change", (_event, cx) => {
      form.base = form.baseField.value().trim();
      form.error = null;
      cx.notify();
    });
    form.body.on("submit", (_event, cx) => this.submitForm(cx));
    this.form = form;
    cx.notify();
    cx.timer.after(50, () => this.form?.title.focus());
    if (base) return;
    cx.spawn(async (cx) => {
      let name = null;
      try {
        name = await defaultBranch(data.remote);
      } catch {
        // gh picks the default itself when the field is left empty.
      }
      if (this.form !== form) return;
      form.loadingBase = false;
      if (name && !form.baseField.value().trim()) {
        form.base = name;
        form.baseField.set_value(name);
      }
      cx.notify();
    });
  }

  closeForm(cx) {
    const form = this.form;
    this.form = null;
    for (const state of [form?.title, form?.baseField, form?.body]) {
      try {
        state?.release();
      } catch {
        // Already freed; nothing to do.
      }
    }
    if (cx) cx.notify();
  }

  submitForm(cx) {
    const form = this.form;
    if (!form || form.busy) return;
    const title = form.title.value().trim();
    const base = form.baseField.value().trim();
    if (!title) {
      form.error = "Add a title first.";
      form.title.focus();
      cx.notify();
      return;
    }
    if (!base) {
      form.error = form.loadingBase
        ? "Still looking up the default branch. Give it a moment, or type one."
        : "Add the branch this should merge into.";
      form.baseField.focus();
      cx.notify();
      return;
    }
    form.busy = true;
    form.error = null;
    cx.notify();
    const body = form.body.value();
    const draft = form.draft;
    cx.spawn(async (cx) => {
      try {
        const created = await createPr({
          cwd: form.cwd,
          remote: form.remote,
          base,
          title,
          body,
          draft,
        });
        if (this.form === form) this.closeForm();
        this.invalidate(this.context);
        notify({
          title: `Created pull request${created.number ? ` #${created.number}` : ""}`,
          body: title,
          level: "success",
          timeout: 4000,
        });
        this.refresh(cx, true);
        cx.notify();
      } catch (error) {
        if (this.form !== form) return;
        form.busy = false;
        // The first stderr line is often a warning; the failure itself is below it.
        const detail = String(error?.detail ?? "")
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line && !/^warning:/i.test(line))[0];
        form.error = `${message(error)}${detail ? ` ${detail.slice(0, 200)}` : ""}`;
        cx.notify();
      }
    });
  }

  signIn() {
    try {
      run("tab.new", {
        name: "GitHub sign in",
        argv: ["gh", "auth", "login"],
        folder: home(),
      });
      notify({
        title: "Finish signing in",
        body: "Complete gh auth login in the new tab, then refresh this panel.",
        level: "info",
        timeout: 4500,
      });
    } catch (error) {
      notify({ title: "Could not open sign-in", body: message(error), level: "error" });
    }
  }

  installGh() {
    openExternal("https://cli.github.com").catch((error) =>
      notify({ title: "Could not open the browser", body: message(error), level: "error" }),
    );
  }

  render(cx) {
    const next = this.contextNow();
    if (!this.context || next.key !== this.context.key) {
      this.context = next;
      this.branchAt = 0;
      const key = this.cacheKey(next);
      const hit = cache.get(key);
      if (hit) {
        this.data = hit.data;
        this.dataKey = key;
        this.error = null;
      } else if (this.dataKey !== key) {
        this.data = null;
        this.dataKey = null;
        this.error = null;
      }
      this.refresh(cx);
    } else {
      this.context = next;
    }

    const t = theme();
    const overlay = Boolean(props()?.overlay);
    const root = v_flex()
      .id("gh-prs-root")
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .bg(overlay ? t.popover : t.background)
      .text_color(t.foreground)
      .text_size(13)
      .when(!overlay, (el) => el.rounded(10).border_1().border_color(t.border))
      // A popup can size itself to content; keep the list from collapsing.
      .when(overlay, (el) => el.min_h(420))
      .child(this.header(t, cx))
      .child(this.filterBar(t, cx))
      .child(this.body(t, cx));

    const footer = this.footer(t, cx);
    return footer ? root.child(footer) : root;
  }

  header(t, cx) {
    const data = this.data;
    const remote = data?.remote;
    const branch = data?.branch;
    return h_flex()
      .h(52)
      .flex_none()
      .px(14)
      .gap(8)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(2)
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .child(div().font_semibold().child(this.heading()))
              .when(this.loading, (el) =>
                el.child(
                  svg("mods/workspace-chrome/spinner.svg")
                    .size(12)
                    .flex_none()
                    .text_color(t.dim)
                    .spin(900),
                ),
              )
              .when(Boolean(data?.pinned), (el) => el.child(chip(t, "branch", t.accent))),
          )
          .child(
            h_flex()
              .gap(5)
              .items_center()
              .text_size(11)
              .text_color(t.dim)
              .when(Boolean(remote), (el) =>
                el.child(div().min_w(0).truncate().child(remote.slug)),
              )
              .when(Boolean(branch), (el) =>
                el.child(div().min_w(0).truncate().child(`· ${branch}`)),
              )
              .when(!remote && !branch, (el) =>
                el.child(div().truncate().child("current repository")),
              ),
          ),
      )
      .child(iconButton(t, "gh-prs-refresh", "↻", (_event, cx) => this.refresh(cx, true)))
      .when(this.canDismiss(), (el) =>
        el.child(iconButton(t, "gh-prs-close", "×", () => this.dismiss())),
      );
  }

  /** Three-way switch: both kinds of items, pull requests only, or issues only. */
  filterBar(t, cx) {
    return h_flex()
      .id("gh-prs-filter")
      .h(30)
      .flex_none()
      .px(10)
      .gap(2)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .children(
        FILTERS.map(({ value, label }) => {
          const active = this.filter === value;
          return h_flex()
            .id(`gh-prs-filter-${value}`)
            .h(21)
            .px(8)
            .flex_none()
            .items_center()
            .rounded(5)
            .cursor_pointer()
            .text_size(10.5)
            .when(active, (el) => el.bg(t.selected).text_color(t.foreground).font_semibold())
            .when(!active, (el) =>
              el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)),
            )
            .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
            .on_click((_event, cx) => this.setFilter(value, cx))
            .child(label);
        }),
      );
  }

  body(t, cx) {
    if (this.form) return this.formView(t, cx);
    if (!this.data) {
      if (this.loading) return this.loadingState(t);
      if (this.error) return this.errorState(t);
      return this.loadingState(t);
    }

    const data = this.data;
    const showPrs = this.filter !== "issues";
    const showIssues = this.filter !== "prs";
    const rows = [];
    if (showPrs) {
      if (data.branch) {
        rows.push(this.sectionLabel(t, "CURRENT BRANCH"));
        rows.push(data.pinned ? this.prRow(data.pinned, t, true, cx) : this.noBranchPr(t, cx));
      }
      rows.push(
        this.sectionLabel(
          t,
          data.others.length
            ? `OPEN PULL REQUESTS · ${data.others.length}`
            : "OPEN PULL REQUESTS",
        ),
      );
      if (data.others.length) rows.push(...data.others.map((pr) => this.prRow(pr, t, false, cx)));
      else rows.push(this.emptyRow(t, "No open pull requests."));
    }
    if (showIssues) {
      rows.push(
        this.sectionLabel(
          t,
          data.issueCount ? `OPEN ISSUES · ${data.issueCount}` : "OPEN ISSUES",
        ),
      );
      if (data.issues?.length) {
        rows.push(...data.issues.map((issue) => this.issueRow(issue, t, cx)));
      } else if (data.issuesError) {
        const disabled = /disabled issues/i.test(data.issuesError);
        rows.push(
          this.emptyRow(
            t,
            disabled ? "Issues are disabled on this repository." : "Could not load issues.",
            disabled ? null : data.issuesError,
          ),
        );
      } else {
        rows.push(this.emptyRow(t, "No open issues."));
      }
    }

    return v_flex()
      .flex_1()
      .min_h(0)
      .when(Boolean(this.error), (el) => el.child(this.banner(t, cx)))
      .when(this.debug, (el) => el.child(this.debugBlock(t)))
      .child(
        v_flex()
          .id("gh-prs-list")
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .p(6)
          .gap(2)
          .children(rows),
      );
  }

  /** The compose form that replaces the list until it is sent or cancelled. */
  formView(t, cx) {
    const form = this.form;
    const label = (text) =>
      div().text_size(9.5).font_semibold().text_color(t.dim).child(text);
    const field = (text, input) =>
      v_flex()
        .w_full()
        .gap(4)
        .child(label(text))
        .child(
          input
            .w_full()
            .h(30)
            .px(8)
            .rounded(6)
            .border_1()
            .border_color(t.input)
            .bg(t.background)
            .text_size(12.5)
            .text_color(t.foreground),
        );
    const draftColor = form.draft ? t.accent : t.muted;
    return v_flex()
      .id("gh-prs-form")
      .flex_1()
      .min_h(0)
      .child(
        // The fields scroll; the send row stays put however short the panel is.
        v_flex()
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .p(12)
          .gap(10)
          .child(field("TITLE", Input.new(form.title)))
          .child(
            h_flex()
              .gap(8)
              .items_end()
              .child(
                v_flex()
                  .w(150)
                  .gap(4)
                  .child(label("BASE"))
                  .child(
                    Input.new(form.baseField)
                      .w_full()
                      .h(30)
                      .px(8)
                      .rounded(6)
                      .border_1()
                      .border_color(t.input)
                      .bg(t.background)
                      .text_size(12.5)
                      .text_color(t.foreground),
                  ),
              )
              .child(
                h_flex()
                  .id("gh-prs-create-draft")
                  .h(30)
                  .flex_none()
                  .px(9)
                  .gap(5)
                  .items_center()
                  .rounded(6)
                  .border_1()
                  .border_color(form.draft ? t.accent : t.input)
                  .cursor_pointer()
                  .text_size(11)
                  .text_color(draftColor)
                  .hover((s) => s.bg(t.hover))
                  .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
                  .on_click((_event, cx) => {
                    form.draft = !form.draft;
                    cx.notify();
                  })
                  .child(form.draft ? "✓" : "")
                  .child("Draft"),
              )
              .child(div().flex_1())
              .when(form.loadingBase, (el) =>
                el.child(div().text_size(9.5).text_color(t.dim).child("finding default branch…")),
              ),
          )
          .child(
            v_flex()
              .gap(4)
              .child(label("BODY"))
              .child(
                Textarea.new(form.body)
                  .w_full()
                  .h(170)
                  .p(8)
                  .rounded(6)
                  .border_1()
                  .border_color(t.input)
                  .bg(t.background)
                  .text_size(12)
                  .text_color(t.foreground),
              ),
          )
      )
      .when(Boolean(form.error), (el) =>
        el.child(
          div()
            .flex_none()
            .mx(12)
            .mb(9)
            .p(8)
            .rounded(6)
            .text_size(10.5)
            .text_color(t.blocked)
            .bg(t.blocked + "18")
            .child(form.error),
        ),
      )
      .child(
        h_flex()
          .flex_none()
          .px(12)
          .py(9)
          .gap(6)
          .items_center()
          .border_t(1)
          .border_color(t.border)
          .child(
            form.busy
              ? disabledButton(t, "gh-prs-create-send", "Creating…", "Talking to GitHub…")
              : textButton(t, "gh-prs-create-send", "Create pull request", (_event, cx) =>
                  this.submitForm(cx),
                ),
          )
          .child(
            plainButton(t, "gh-prs-create-cancel", "Cancel", (_event, cx) => this.closeForm(cx)),
          )
          .child(div().flex_1())
          .child(
            div()
              .min_w(0)
              .truncate()
              .text_size(9.5)
              .text_color(t.dim)
              .child(`${form.branch} → ${form.base || "default"}`),
          ),
      );
  }

  sectionLabel(t, label) {
    return h_flex()
      .px(6)
      .pt(8)
      .pb(3)
      .text_size(10)
      .font_semibold()
      .text_color(t.dim)
      .child(label);
  }

  emptyRow(t, text, detail) {
    return div()
      .px(8)
      .py(12)
      .text_size(11.5)
      .text_color(t.dim)
      .when(Boolean(detail), (el) => el.tooltip(detail))
      .child(text);
  }

  noBranchPr(t, cx) {
    const blocker = this.createBlocker();
    const action =
      blocker === null
        ? textButton(t, "gh-prs-create", "Create", (_event, cx) => this.openForm(cx))
        : disabledButton(t, "gh-prs-create", "Create", blocker);
    return h_flex()
      .mx(2)
      .p(10)
      .rounded(8)
      .gap(8)
      .items_center()
      .bg(t.raised)
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_size(11.5)
          .text_color(t.muted)
          .child(`No pull request for ${this.data?.branch ?? "this branch"}`),
      )
      .child(action);
  }

  prRow(pr, t, pinned, cx) {
    const state = prState(pr);
    const check = summarizeChecks(pr.statusCheckRollup);
    const counts = checkCounts(pr.statusCheckRollup);
    const merge = mergeStatus(pr);
    const author = pr.author?.login ? `@${pr.author.login}` : "";
    const color = stateColor(t, state);
    return v_flex()
      .id(`gh-pr-${pr.number}`)
      .mx(2)
      .p(9)
      .rounded(8)
      .gap(4)
      .cursor_pointer()
      .when(pinned, (el) => el.bg(t.selected))
      .hover((s) => s.bg(t.hover))
      .on_click(() => this.openPr(pr))
      .child(
        h_flex()
          .gap(7)
          .items_center()
          .child(div().size(7).rounded(4).flex_none().bg(color))
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(12.5)
              .when(pinned, (el) => el.font_semibold())
              .child(pr.title || "(untitled)"),
          )
          .child(div().flex_none().text_size(10.5).text_color(t.dim).child(`#${pr.number}`)),
      )
      .child(
        h_flex()
          .gap(5)
          .items_center()
          .text_size(10.5)
          .text_color(t.dim)
          .when(Boolean(author), (el) => el.child(div().min_w(0).truncate().child(author)))
          .when(pinned, (el) => el.child(chip(t, "current", t.accent)))
          .when(Boolean(pr.isCrossRepository), (el) => el.child(chip(t, "fork", t.muted)))
          .when(state !== "open", (el) => el.child(chip(t, state, color)))
          .child(div().flex_1())
          .when(Boolean(check), (el) => el.child(checkBadge(t, check, counts)))
          .when(Boolean(merge), (el) => el.child(mergeBadge(t, merge)))
          .child(div().flex_none().child(timeAgo(pr.updatedAt)))
          .child(
            h_flex()
              .id(`gh-copy-${pr.number}`)
              .size(16)
              .flex_none()
              .items_center()
              .justify_center()
              .rounded(4)
              .cursor_pointer()
              .text_size(11)
              .text_color(t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
              .on_click((_event, cx) => {
                cx.stop_propagation();
                this.copyPr(pr);
              })
              .child(svg("mods/gh-prs/copy.svg").size(11)),
          ),
      );
  }

  issueRow(issue, t, cx) {
    const state = issueState(issue);
    const color = stateColor(t, state);
    const author = issue.author?.login ? `@${issue.author.login}` : "";
    const labels = issueLabels(issue);
    const shown =
      labels.slice(0, 2).join(" · ") + (labels.length > 2 ? ` +${labels.length - 2}` : "");
    return v_flex()
      .id(`gh-issue-${issue.number}`)
      .mx(2)
      .p(9)
      .rounded(8)
      .gap(4)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click(() => this.openIssue(issue))
      .child(
        h_flex()
          .gap(7)
          .items_center()
          .child(div().size(7).rounded(4).flex_none().bg(color))
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(12.5)
              .child(issue.title || "(untitled)"),
          )
          .child(div().flex_none().text_size(10.5).text_color(t.dim).child(`#${issue.number}`)),
      )
      .child(
        h_flex()
          .gap(5)
          .items_center()
          .text_size(10.5)
          .text_color(t.dim)
          .when(Boolean(author), (el) => el.child(div().min_w(0).truncate().child(author)))
          .when(state !== "open", (el) => el.child(chip(t, state, color)))
          .when(labels.length > 0, (el) =>
            el.child(
              div()
                .min_w(0)
                .truncate()
                .text_size(9.5)
                .text_color(t.dim)
                .tooltip(labels.join(", "))
                .child(shown),
            ),
          )
          .child(div().flex_1())
          .child(div().flex_none().child(timeAgo(issue.updatedAt)))
          .child(
            h_flex()
              .id(`gh-issue-copy-${issue.number}`)
              .size(16)
              .flex_none()
              .items_center()
              .justify_center()
              .rounded(4)
              .cursor_pointer()
              .text_size(11)
              .text_color(t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
              .on_click((_event, cx) => {
                cx.stop_propagation();
                this.copyIssue(issue);
              })
              .child(svg("mods/gh-prs/copy.svg").size(11)),
          ),
      );
  }

  loadingState(t) {
    const label =
      this.filter === "issues"
        ? "Loading issues…"
        : this.filter === "prs"
          ? "Loading pull requests…"
          : "Loading pull requests and issues…";
    return v_flex()
      .flex_1()
      .items_center()
      .justify_center()
      .gap(8)
      .text_color(t.dim)
      .child(svg("mods/workspace-chrome/spinner.svg").size(18).spin(900))
      .child(div().text_size(11.5).child(label));
  }

  errorState(t) {
    // Handlers must notify with the cx they are called with, never a render's.
    const retry = (_event, cx) => this.refresh(cx, true);
    const kind = this.error?.kind ?? "other";
    const info = {
      "missing-gh": {
        title: "GitHub CLI not found",
        body: "Install gh, or make it visible to Herdr. App PATHs usually miss mise/asdf/nix shell setup; this mod also checks the usual install paths, mise and your login shell.",
        action: ["Install gh", () => this.installGh()],
      },
      auth: {
        title: "Sign in to GitHub",
        body: "gh is installed here but not signed in. Sign-in happens on this machine only.",
        action: ["Sign in", () => this.signIn()],
      },
      "not-git": {
        title: "Not a git repository",
        body: "Open a terminal in a git repository to see its pull requests and issues.",
        action: null,
      },
      "no-remote": {
        title: "No GitHub remote",
        body: "This repository has no remote that maps to GitHub.",
        action: null,
      },
      "issues-disabled": {
        title: "Issues are disabled",
        body: "This repository has issues turned off. Its pull requests still work.",
        action: null,
      },
      "rate-limit": {
        title: "GitHub rate limit reached",
        body: "Wait a few minutes, then refresh.",
        action: ["Retry", retry],
      },
      network: {
        title: "Could not reach GitHub",
        body: "Check your connection, then refresh.",
        action: ["Retry", retry],
      },
      location: {
        title: "No active folder",
        body: "Open a terminal in a git repository, or select a space first.",
        action: null,
      },
      machine: {
        title: "Machine unreachable",
        body: "Herdr could not run git on the space's machine. Check the connection.",
        action: ["Retry", retry],
      },
      other: {
        title: "Could not load from GitHub",
        body: this.error?.message ?? "The GitHub CLI failed.",
        action: ["Retry", retry],
      },
    }[kind] ?? null;

    const detail = String(this.error?.detail ?? "").trim().slice(0, 500);
    return v_flex()
      .flex_1()
      .min_h(0)
      .overflow_y_scrollbar()
      .justify_center()
      .p(18)
      .gap(9)
      .child(div().text_size(13.5).font_semibold().child(info?.title ?? "Something went wrong"))
      .child(div().text_size(11.5).text_color(t.muted).child(info?.body ?? ""))
      .when(Boolean(detail), (el) =>
        el.child(
          div()
            .text_size(10.5)
            .text_color(t.dim)
            .child(detail),
        ),
      )
      .when(Boolean(info?.action), (el) =>
        el.child(
          h_flex()
            .gap(6)
            .child(textButton(t, "gh-prs-error-action", info.action[0], info.action[1])),
        ),
      )
      .child(this.debugBlock(t));
  }

  debugBlock(t) {
    const lines = diagnostics();
    const text = lines.join("\n");
    return v_flex()
      .mt(2)
      .w_full()
      .min_h(0)
      .p(8)
      .rounded(6)
      .bg(t.raised)
      .gap(4)
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(div().flex_1().text_size(10).font_semibold().text_color(t.muted).child("Diagnostics"))
          .child(
            h_flex()
              .id("gh-prs-copy-debug")
              .px(6)
              .py(2)
              .flex_none()
              .rounded(4)
              .cursor_pointer()
              .text_size(10)
              .text_color(t.accent)
              .hover((s) => s.bg(t.hover))
              .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
              .on_click(async () => {
                try {
                  await copyText(text);
                  notify({ title: "Copied diagnostics", level: "success", timeout: 1800 });
                } catch (error) {
                  notify({ title: "Could not copy diagnostics", body: message(error), level: "error" });
                }
              })
              .child("copy"),
          ),
      )
      .child(
        v_flex()
          .id("gh-prs-debug-lines")
          .max_h(220)
          .min_h(0)
          .overflow_y_scrollbar()
          .gap(1)
          .children(
            (lines.length ? lines : ["No diagnostics yet."]).map((line) =>
              div().text_size(9.5).text_color(t.dim).child(line),
            ),
          ),
      );
  }

  banner(t, cx) {
    return h_flex()
      .mx(2)
      .mb(3)
      .p(8)
      .rounded(6)
      .gap(8)
      .items_center()
      .bg(t.blocked + "18")
      .child(
        div()
          .flex_1()
          .min_w(0)
          .text_size(10.5)
          .text_color(t.blocked)
          .child(this.error?.message ?? "Refresh failed."),
      )
      .child(
        h_flex()
          .id("gh-prs-retry")
          .px(6)
          .py(2)
          .rounded(4)
          .flex_none()
          .cursor_pointer()
          .text_size(10.5)
          .text_color(t.blocked)
          .hover((s) => s.bg(t.hover))
          .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
          .on_click((_event, cx) => this.refresh(cx, true))
          .child("Retry"),
      );
  }

  footer(t, cx) {
    const data = this.data;
    if (!data) return null;
    const showPrs = this.filter !== "issues";
    const showIssues = this.filter !== "prs";
    const parts = [`Updated ${timeAgo(data.at)}`];
    if (showPrs && data.openCount) {
      parts.push(`${data.openCount} PR${data.openCount === 1 ? "" : "s"}`);
    }
    if (showIssues && data.issueCount) {
      parts.push(`${data.issueCount} issue${data.issueCount === 1 ? "" : "s"}`);
    }
    if (showPrs && data.truncated) parts.push("first 100 PRs");
    if (showIssues && data.issuesTruncated) parts.push("first 100 issues");
    return h_flex()
      .h(28)
      .flex_none()
      .px(12)
      .gap(6)
      .items_center()
      .border_t(1)
      .border_color(t.border)
      .text_size(10.5)
      .text_color(t.dim)
      .child(div().flex_1().min_w(0).truncate().child(parts.join(" · ")))
      .when(Boolean(data.machine), (el) => el.child(div().flex_none().child(data.machine)))
      .child(
        h_flex()
          .id("gh-prs-debug-toggle")
          .flex_none()
          .cursor_pointer()
          .text_color(this.debug ? t.accent : t.dim)
          .hover((s) => s.text_color(t.foreground))
          .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
          .on_click((_event, cx) => {
            this.debug = !this.debug;
            cx.notify();
          })
          .child(this.debug ? "hide debug" : "debug"),
      );
  }
}
