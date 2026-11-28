// GitHub pull requests for the active repo and branch.
//
// The panel follows the focused terminal (like the Changes panel): its cwd,
// machine and branch. It reads the repo's remote with git on that machine,
// then asks gh for PRs on THIS machine, so GitHub auth only ever lives locally.
//
// Opens from the right-side panel (layout block id "gh-prs", toggled with
// layout.toggle) or as a popup from the command palette (mod.open).

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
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
import { copyText, diagnostics, loadPrs, note, openExternal } from "./gh.js";
import { compareUrl, prState, reviewLabel, summarizeChecks, timeAgo } from "./lib.js";

const MOD = "gh-prs";
const CACHE_MS = 60_000;
const POLL_MS = 60_000;

/** Shared by the panel copy and the palette popup copy. */
const cache = new Map();

const message = (error) => String(error?.message ?? error ?? "Something went wrong.");

/** The folder, machine and branch the focused terminal is looking at. */
function location() {
  const space = spaces().find((s) => s.active);
  const active = focused();
  const pane = active?.pane ? panes().find((p) => p.pane === active.pane) : null;
  const on =
    active?.pane === null
      ? active.terminal?.includes("/")
        ? active.terminal.split("/")[0]
        : null
      : space?.machine ?? null;
  return {
    cwd: pane?.cwd || active?.cwd || space?.folder || null,
    on: on ?? null,
    // A focused layout terminal has no pane: let git read its branch instead of
    // borrowing the space's first terminal, which may be another tab.
    branch: pane?.branch || (active?.pane === null ? null : space?.branch) || null,
  };
}

const locationKey = (loc) => JSON.stringify([loc.on ?? null, loc.cwd ?? null, loc.branch ?? null]);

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

function checkBadge(t, state) {
  const glyph = state === "pass" ? "✓" : state === "fail" ? "✕" : "●";
  const color = state === "pass" ? t.done : state === "fail" ? t.blocked : t.working;
  return div().flex_none().text_size(11).text_color(color).child(glyph);
}

function reviewBadge(t, review) {
  const color = review.kind === "pass" ? t.done : review.kind === "fail" ? t.blocked : t.working;
  return chip(t, review.label, color);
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
    this.debug = false;
    if (checking()) return;
    note("panel init: gh-prs diagnostics build 2");
    this.refresh(cx);
    cx.timer.every(1000, (cx) => this.tick(cx));
  }

  contextNow() {
    const loc = location();
    return { ...loc, key: locationKey(loc) };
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

    const hit = cache.get(context.key);
    if (!force && hit && Date.now() - hit.at < CACHE_MS) {
      this.data = hit.data;
      this.dataKey = context.key;
      this.error = null;
      this.loading = false;
      return;
    }
    if (this.loading && this.loadingKey === context.key && !force) return;

    this.loading = true;
    this.loadingKey = context.key;
    const id = ++this.request;
    cx.spawn(async (cx) => {
      let data = null;
      let error = null;
      try {
        data = await loadPrs(context);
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
        cache.set(context.key, { data, at: Date.now() });
        this.data = data;
        this.dataKey = context.key;
        this.error = null;
        this.retryAt = 0;
      } else {
        this.error = error;
        this.retryAt = Date.now() + 30_000;
        const old = cache.get(context.key);
        if (old) {
          this.data = old.data;
          this.dataKey = context.key;
        } else {
          this.data = null;
          this.dataKey = null;
        }
      }
      cx.notify();
    });
  }

  tick(cx) {
    const shown = this.shown();
    const wasShown = this.wasShown;
    this.wasShown = shown;

    const next = this.contextNow();
    if (!this.context || next.key !== this.context.key) {
      this.context = next;
      const hit = cache.get(next.key);
      if (hit) {
        this.data = hit.data;
        this.dataKey = next.key;
        this.error = null;
      } else if (this.dataKey !== next.key) {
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

    const age = Date.now() - (this.data?.at ?? 0);
    if (age >= POLL_MS || ((!wasActive || !wasShown) && age > 10_000)) this.refresh(cx);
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

  createPr() {
    const url = compareUrl(this.data?.remote, this.data?.branch);
    if (!url) return;
    openExternal(url).catch((error) =>
      notify({ title: "Could not open GitHub", body: message(error), level: "error" }),
    );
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
      const hit = cache.get(next.key);
      if (hit) {
        this.data = hit.data;
        this.dataKey = next.key;
        this.error = null;
      } else if (this.dataKey !== next.key) {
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
      .child(this.body(t, cx));

    const footer = this.footer(t, cx);
    return footer ? root.child(footer) : root;
  }

  header(t, cx) {
    const data = this.data;
    const remote = data?.remote;
    const branch = data?.branch ?? this.context?.branch;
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
              .child(div().font_semibold().child("Pull requests"))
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
      .child(iconButton(t, "gh-prs-refresh", "↻", () => this.refresh(cx, true)))
      .when(this.canDismiss(), (el) =>
        el.child(iconButton(t, "gh-prs-close", "×", () => this.dismiss())),
      );
  }

  body(t, cx) {
    if (!this.data) {
      if (this.loading) return this.loadingState(t);
      if (this.error) return this.errorState(t, cx);
      return this.loadingState(t);
    }

    const data = this.data;
    const rows = [];
    if (data.branch) {
      rows.push(this.sectionLabel(t, "CURRENT BRANCH"));
      rows.push(data.pinned ? this.prRow(data.pinned, t, true, cx) : this.noBranchPr(t));
    }
    rows.push(
      this.sectionLabel(
        t,
        data.others.length ? `OPEN · ${data.others.length}` : "OPEN",
      ),
    );
    if (data.others.length) rows.push(...data.others.map((pr) => this.prRow(pr, t, false, cx)));
    else rows.push(div().px(8).py(12).text_size(11.5).text_color(t.dim).child("No open pull requests."));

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

  noBranchPr(t) {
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
      .child(textButton(t, "gh-prs-create", "Create", () => this.createPr()));
  }

  prRow(pr, t, pinned, cx) {
    const state = prState(pr);
    const check = summarizeChecks(pr.statusCheckRollup);
    const review = reviewLabel(pr.reviewDecision);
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
          .when(Boolean(check), (el) => el.child(checkBadge(t, check)))
          .when(Boolean(review), (el) => el.child(reviewBadge(t, review)))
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

  loadingState(t) {
    return v_flex()
      .flex_1()
      .items_center()
      .justify_center()
      .gap(8)
      .text_color(t.dim)
      .child(svg("mods/workspace-chrome/spinner.svg").size(18).spin(900))
      .child(div().text_size(11.5).child("Loading pull requests…"));
  }

  errorState(t, cx) {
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
        body: "Open a terminal in a git repository to see its pull requests.",
        action: null,
      },
      "no-remote": {
        title: "No GitHub remote",
        body: "This repository has no remote that maps to GitHub.",
        action: null,
      },
      "rate-limit": {
        title: "GitHub rate limit reached",
        body: "Wait a few minutes, then refresh.",
        action: ["Retry", () => this.refresh(cx, true)],
      },
      network: {
        title: "Could not reach GitHub",
        body: "Check your connection, then refresh.",
        action: ["Retry", () => this.refresh(cx, true)],
      },
      location: {
        title: "No active folder",
        body: "Open a terminal in a git repository, or select a space first.",
        action: null,
      },
      machine: {
        title: "Machine unreachable",
        body: "Herdr could not run git on the space's machine. Check the connection.",
        action: ["Retry", () => this.refresh(cx, true)],
      },
      other: {
        title: "Could not load pull requests",
        body: this.error?.message ?? "The GitHub CLI failed.",
        action: ["Retry", () => this.refresh(cx, true)],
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
          .on_click(() => this.refresh(cx, true))
          .child("Retry"),
      );
  }

  footer(t, cx) {
    const data = this.data;
    if (!data) return null;
    const parts = [`Updated ${timeAgo(data.at)}`];
    if (data.openCount) parts.push(`${data.openCount} open`);
    if (data.truncated) parts.push("first 100");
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
