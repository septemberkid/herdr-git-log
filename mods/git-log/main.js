import { View, div, svg, PathBuilder } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, ScrollHandle, v_virtual_list } from "gpui-base";
import { spaces, panes, agents, focused, exec, theme, settings, props, run, nextCommand, window as appWindow } from "herdr";
import { layoutGraph, LANE_COLORS } from "./graph.js";
import { diffRows, diffRow, displayColumns, rowHeight, charWidth } from "./diff.js";

// The log pane and the diff pane it opens are separate copies of this mod; they share the selected file here.
// agentPick (the agent Ask sends to) lives here too, so a reload of the mod keeps the choice.
const shared = globalThis[Symbol.for("git-log.v1")] ??= { rev: 0, diff: null, diffAt: 0, agentPick: null, helpOpen: true };
const agentName = (a) => a.pane_name || a.program.name;

const REFS_ARGS = ["for-each-ref", "--format=%(refname)%00%(HEAD)%00%(objectname)", "refs/heads", "refs/remotes", "refs/tags"];
const POLL_MS = 3000;
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false"];
const ROWH = 26, BRANCHW = 230, DETAILW = 380, AUTHORW = 100, TIMEW = 160, ASKW = 70, PAGE = 500;

const pad = (n) => String(n).padStart(2, "0");
function timeParts(seconds) {
  const d = new Date(seconds * 1000), h = d.getHours();
  return { date: `${pad(d.getMonth() + 1)}/${pad(d.getDate())}/${d.getFullYear()}`, time: `${pad(h % 12 || 12)}:${pad(d.getMinutes())} ${h >= 12 ? "PM" : "AM"}` };
}
const fmtTime = (seconds) => { const p = timeParts(seconds); return `${p.date} ${p.time}`; };
// "HEAD -> main" is one decoration for git but two chips for people.
const flatRefs = (refs) => refs.flatMap((r) => r.startsWith("HEAD -> ") ? ["HEAD", r.slice(8)] : [r]);

const LOG_FORMAT = "%x01%H%x01%P%x01%an%x01%ae%x01%at%x01%D%x01%s";
function parseLog(out) {
  return out.split("\n").filter(Boolean).map((line, idx) => {
    const [, hash, parents, author, email, at, deco, subject] = line.split("\x01");
    return { hash, parents: parents ? parents.split(" ") : [], author, email, at: Number(at), refs: deco ? deco.split(", ").filter(Boolean) : [], subject, idx };
  });
}

function buildTree(files) {
  const root = { dirs: new Map(), files: [] };
  for (const f of files) {
    const parts = f.path.split("/"), name = parts.pop();
    let node = root;
    for (const part of parts) {
      if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), files: [] });
      node = node.dirs.get(part);
    }
    node.files.push({ ...f, name });
  }
  return root;
}
const countFiles = (node) => node.files.length + [...node.dirs.values()].reduce((n, d) => n + countFiles(d), 0);

// A folder with a single sub-folder and no files folds into one row, like "tools/training-pptx".
function flatten(node, prefix, depth, collapsed, out) {
  for (const [name, child] of [...node.dirs].sort(([a], [b]) => a.localeCompare(b))) {
    let label = name, path = prefix ? `${prefix}/${name}` : name, cur = child;
    while (cur.files.length === 0 && cur.dirs.size === 1) {
      const [[next, sub]] = cur.dirs;
      label += `/${next}`; path += `/${next}`; cur = sub;
    }
    out.push({ kind: "dir", label, path, dirKey: path, depth, count: countFiles(cur) });
    if (!collapsed.has(path)) flatten(cur, path, depth + 1, collapsed, out);
  }
  for (const f of [...node.files].sort((a, b) => a.name.localeCompare(b.name))) out.push({ kind: "file", f, depth, dirKey: null });
}

export default class GitLog extends View {
  init(_props, cx) {
    this.isDiff = props()?.diff === true;
    if (this.isDiff) {
      this.rev = -1; this.rows = []; this.longest = 0; this.gutterChars = 4; this.title = "";
      shared.diffAt = Date.now();
      cx.timer.every(400, (cx) => this.diffTick(cx));
      return;
    }
    this.commits = []; this.graph = { rows: [], width: 16 };
    this.refs = { local: [], remote: {}, tags: [], head: null };
    this.filter = null; this.sel = null; this.selFile = null; this.detail = null; this.cfiles = [];
    this.repos = []; this.root = null; this.on = null; this.loading = false;
    this.query = ""; this.author = null; this.menu = null; this.menuClosedAt = 0; this.multi = new Set();
    this.qInput = InputState.new({ placeholder: "Text or hash" });
    this.qInput.on("change", (_e, cx) => { this.query = this.qInput.value(); this.refilter(cx, 300); });
    // Typing in either box must not trigger the list shortcuts.
    this.typing = false; this.anchor = null; this.pending = null;
    this.handle = cx.focus_handle(); this.commitScroll = ScrollHandle.new();
    this.branchScroll = ScrollHandle.new(); this.fileScroll = ScrollHandle.new();
    this.zone = "commits"; this.bCursor = 0; this.fCursor = 0;
    this.limit = PAGE; this.loadingMore = false; this.copied = null;
    this.authors = []; this.authorsKey = null; this.logTok = 0; this.searchTok = 0; this.searching = false;
    this.qInput.on("focus", () => { this.typing = true; });
    this.qInput.on("blur", () => { this.typing = false; });
    this.qInput.on("submit", () => this.handle.focus());
    cx.spawn(async (cx) => { for (;;) { if ((await nextCommand()) === "focus") this.handle.focus(); cx.notify(); } });
    this.collapsed = new Set(); this.search = ""; this.error = null; this.note = null; this.sent = null;
    this.input = InputState.new({ placeholder: "Branch or tag" });
    this.input.on("change", (_e, cx) => { this.search = this.input.value(); cx.notify(); });
    this.input.on("focus", () => { this.typing = true; });
    this.input.on("blur", () => { this.typing = false; });
    this.stamp = null; this.polling = false;
    this.reload(cx);
    cx.timer.every(POLL_MS, (cx) => this.poll(cx));
  }

  // -- data --------------------------------------------------------------

  async git(args) {
    const r = await exec("git", [...READ, ...args], { cwd: this.root, on: this.on });
    if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
    return r.stdout;
  }

  // A mod pane has no folder, and the space folder is often a parent of the repos. So look at the
  // terminals of this space (agents first, most recent first) and keep each distinct repo root.
  reload(cx) {
    const space = spaces().find((s) => s.active), on = space?.machine ?? null;
    this.on = on;
    if (this.loading) return;
    this.loading = true; cx.notify();
    const started = Date.now(), tabs = new Set((space?.tabs ?? []).map((t) => t.id)), seq = new Map(agents().map((a) => [a.pane, a.seq]));
    const cwds = panes().filter((p) => p.terminal && p.cwd && tabs.has(p.tab)).sort((a, b) => (seq.get(b.pane) ?? -1) - (seq.get(a.pane) ?? -1)).map((p) => p.cwd);
    if (space?.folder) cwds.push(space.folder);
    cx.spawn(async (cx) => {
      try {
        // A stale terminal cwd (deleted folder) makes exec reject; skip it and only surface the error if no repo is found.
        let firstErr = null;
        const tops = await Promise.all([...new Set(cwds)].map((cwd) => exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).then((r) => r.code === 0 ? r.stdout.trim() : null, (e) => { firstErr ??= e; return null; })));
        this.repos = [...new Set(tops.filter(Boolean))];
        if (!this.repos.length) throw firstErr ?? new Error("No git repository in this space");
        if (!this.repos.includes(this.root)) this.root = this.repos[0];
        await Promise.all([this.loadRefs(), this.loadLog()]);
        this.error = null;
      } catch (e) { this.error = String(e); }
      // Git answers in a few ms, too fast to see the spinner, so keep it up a moment.
      const left = 600 - (Date.now() - started);
      if (left > 0) await cx.sleep(left);
      this.loading = false;
      cx.notify();
    });
  }

  // Every ref and its tip in one string: a new commit, branch, tag or fetch changes it. A detached HEAD that
  // moves without touching a ref is not seen until the next manual refresh.
  async poll(cx) {
    if (!this.root || this.loading || this.polling || appWindow()?.active === false) return;
    this.polling = true;
    try {
      const out = await this.git(REFS_ARGS);
      if (this.stamp !== null && (out !== this.stamp || this.error)) {
        await Promise.all([this.loadRefs(), this.loadLog()]);
        this.error = null;
        cx.notify();
      }
    } catch (e) {
      this.error = `Auto refresh failed: ${e}`;
      cx.notify();
    } finally {
      this.polling = false;
    }
  }

  nextRepo(cx) {
    if (this.repos.length < 2) return;
    this.root = this.repos[(this.repos.indexOf(this.root) + 1) % this.repos.length];
    this.filter = null; this.author = null; this.menu = null; this.multi = new Set(); this.limit = PAGE; this.sel = null; this.detail = null; this.cfiles = []; this.selFile = null; this.search = ""; this.input.set_value(""); this.query = ""; this.qInput.set_value(""); this.authorsKey = null;
    cx.spawn(async (cx) => {
      try { await Promise.all([this.loadRefs(), this.loadLog()]); this.error = null; } catch (e) { this.error = String(e); }
      cx.notify();
    });
    cx.notify();
  }

  async loadRefs() {
    const out = await this.git(REFS_ARGS);
    this.stamp = out;
    const refs = { local: [], remote: {}, tags: [], head: null };
    for (const line of out.split("\n").filter(Boolean)) {
      const [ref, star] = line.split("\0");
      if (ref.startsWith("refs/heads/")) { const n = ref.slice(11); refs.local.push(n); if (star === "*") refs.head = n; }
      else if (ref.startsWith("refs/remotes/")) {
        const n = ref.slice(13);
        if (n.endsWith("/HEAD")) continue;
        const [remote, ...rest] = n.split("/");
        (refs.remote[remote] ??= []).push({ name: n, label: rest.join("/") });
      } else refs.tags.push(ref.slice(10));
    }
    this.refs = refs;
  }

  // Search and user filters run in git, so they reach the whole history and not only what is loaded.
  async loadLog() {
    const tok = ++this.logTok, target = this.filter ? [this.filter] : ["--all"], q = this.query.trim();
    const narrow = [];
    if (q) narrow.push(`--grep=${q}`);
    if (this.author) narrow.push(`--author=${this.author}`);
    // -F so a query such as "fix(api)" is plain text, not a regex.
    const args = ["log", "--topo-order", ...target, ...(narrow.length ? ["-F", "-i", ...narrow] : []), "-n", String(this.limit), `--format=${LOG_FORMAT}`, "--"];
    const wantHash = /^[0-9a-f]{4,40}$/i.test(q) && !this.author, wantAuthors = this.authorsKey !== target.join(" ");
    const [out, byHash, authors] = await Promise.all([
      this.git(args),
      wantHash ? exec("git", [...READ, "log", "-1", `--format=${LOG_FORMAT}`, `${q}^{commit}`, "--"], { cwd: this.root, on: this.on }) : null,
      wantAuthors ? this.git(["shortlog", "-sn", ...target]) : null,
    ]);
    if (tok !== this.logTok) return;
    let list = parseLog(out);
    if (byHash?.code === 0) {
      const hit = parseLog(byHash.stdout)[0];
      if (hit && !list.some((c) => c.hash === hit.hash)) list = [hit, ...list].map((c, idx) => ({ ...c, idx }));
    }
    this.commits = list;
    this.graph = layoutGraph(list, ROWH);
    if (authors !== null) {
      this.authors = authors.split("\n").map((l) => /^\s*\d+\s+(.+)$/.exec(l)?.[1]).filter(Boolean);
      this.authorsKey = target.join(" ");
    }
  }

  isFiltered() { return Boolean(this.query.trim() || this.author); }

  // Reload the log for a changed search or user; typing waits until the box rests.
  refilter(cx, wait = 0) {
    const tok = ++this.searchTok;
    this.limit = PAGE; this.multi = new Set(); this.searching = true;
    cx.spawn(async (cx) => {
      if (wait) await cx.sleep(wait);
      if (tok !== this.searchTok) return;
      try { await this.loadLog(); this.error = null; } catch (e) { this.error = String(e); }
      if (tok === this.searchTok) this.searching = false;
      cx.notify();
    });
    cx.notify();
  }

  setFilter(name, cx) { this.applyFilter(this.filter === name ? null : name, cx); }

  applyFilter(name, cx) {
    this.filter = name; this.author = null; this.menu = null; this.multi = new Set(); this.limit = PAGE;
    this.sel = null; this.detail = null; this.cfiles = []; this.selFile = null;
    cx.spawn(async (cx) => {
      try { await this.loadLog(); this.error = null; } catch (e) { this.error = String(e); }
      cx.notify();
    });
    cx.notify();
  }

  pick(c, cx) {
    this.sel = c.hash; this.selFile = null; this.detail = null; this.cfiles = []; this.fCursor = 0; this.note = null; this.sent = null;
    const hash = c.hash, root = this.root, on = this.on;
    const run1 = (args) => exec("git", [...READ, ...args], { cwd: root, on });
    cx.spawn(async (cx) => {
      try {
        const [msg, status, stat, branches, ancestor] = await Promise.all([
          run1(["show", "-s", "--format=%B", hash]),
          run1(["show", "--format=", "--name-status", "--no-renames", "-z", hash]),
          run1(["show", "--format=", "--numstat", "--no-renames", "-z", hash]),
          run1(["branch", "-a", "--contains", hash, "--format=%(refname:short)"]),
          run1(["merge-base", "--is-ancestor", hash, "HEAD"]),
        ]);
        for (const r of [msg, status, stat, branches]) if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        if (this.sel !== hash) return;

        const text = msg.stdout.replace(/\s+$/, ""), nl = text.indexOf("\n");
        const remotes = Object.keys(this.refs.remote);
        // A bare remote name is how short refnames print origin/HEAD.
        const names = branches.stdout.split("\n").map((s) => s.trim()).filter((n) => n && !n.startsWith("(") && !n.endsWith("/HEAD") && !(remotes.includes(n) && !this.refs.local.includes(n)));
        this.detail = {
          hash, author: c.author, email: c.email, at: c.at, refs: flatRefs(c.refs),
          subject: nl < 0 ? text : text.slice(0, nl), body: nl < 0 ? "" : text.slice(nl + 1).trim(),
          branches: [...(ancestor.code === 0 ? ["HEAD"] : []), ...names],
        };

        const stats = {};
        for (const entry of stat.stdout.replace(/^\n+/, "").split("\0")) {
          const [a, d, ...parts] = entry.split("\t");
          if (parts.length) stats[parts.join("\t")] = { add: Number(a) || 0, del: Number(d) || 0 };
        }
        const tokens = status.stdout.replace(/^\n+/, "").split("\0").filter(Boolean), files = [];
        for (let i = 0; i + 1 < tokens.length; i += 2) files.push({ status: tokens[i][0], path: tokens[i + 1], ...(stats[tokens[i + 1]] ?? { add: 0, del: 0 }) });
        this.cfiles = files;
      } catch (e) { if (this.sel === hash) this.note = `Cannot read commit: ${e}`; }
      cx.notify();
    });
    cx.notify();
  }

  openDiff(f, cx) {
    this.selFile = f.path;
    shared.diff = { root: this.root, on: this.on, hash: this.sel, path: f.path };
    shared.rev++;
    // A live diff pane beats the heartbeat within 400ms; otherwise open one beside this pane.
    if (Date.now() - shared.diffAt > 1500) run("pane.split", { direction: "right", mod: "git-log", props: { diff: true } });
    cx.notify();
  }

  // A chosen agent wins. Otherwise: mod panes have no terminal focus, so fall back to the most recently
  // active agent in this tab, then this space.
  target() {
    if (shared.agentPick) {
      const picked = agents().find((a) => a.address === shared.agentPick);
      if (picked) return picked;
      shared.agentPick = null;
      this.note = "The chosen agent is gone, using auto";
    }
    const f = focused();
    if (!f) return null;
    const mine = agents().filter((a) => a.space === f.space), recent = (list) => [...list].sort((a, b) => b.seq - a.seq)[0];
    return mine.find((a) => a.focused) ?? recent(mine.filter((a) => a.tab === f.tab)) ?? recent(mine) ?? null;
  }

  // Messages in the status strip go away on their own.
  flash(cx) {
    const tok = this.msgTok = (this.msgTok ?? 0) + 1;
    cx.spawn(async (cx) => {
      await cx.sleep(5000);
      if (this.msgTok === tok) { this.note = null; this.sent = null; cx.notify(); }
    });
  }

  // An agent that is working or waiting on someone is left alone: the text would land in the middle of its turn.
  ask(text, cx) {
    this.note = null; this.sent = null;
    const agent = this.target();
    if (!agent) { this.note ??= "No agent in this space"; this.flash(cx); cx.notify(); return; }
    if (agent.status === "working" || agent.status === "blocked") {
      this.note = `${agentName(agent)} is ${agent.status}: pick another agent in the Agent menu, or wait`;
      this.flash(cx); cx.notify(); return;
    }
    cx.spawn(async (cx) => {
      try {
        const r = await exec("hc", ["send", agent.address, text]);
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        this.sent = `Sent to ${agentName(agent)} (${agent.space_name} / ${agent.tab_name})`;
      } catch (e) { this.note = `Cannot send to agent: ${e}`; }
      this.flash(cx);
      cx.notify();
    });
    cx.notify();
  }

  // -- diff pane ---------------------------------------------------------

  diffTick(cx) {
    shared.diffAt = Date.now();
    if (shared.rev === this.rev) return;
    this.rev = shared.rev;
    this.loadDiff(shared.diff, this.rev, cx);
  }

  loadDiff(d, rev, cx) {
    if (!d) return;
    this.title = `${d.path} · ${d.hash.slice(0, 8)}`; this.rows = []; this.longest = 0;
    cx.spawn(async (cx) => {
      let lines;
      try {
        const r = await exec("git", [...READ, "show", "--format=", "--no-color", "--no-ext-diff", "--no-textconv", d.hash, "--", d.path], { cwd: d.root, on: d.on });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        lines = r.stdout.replace(/^\n+/, "").replace(/\n$/, "").split("\n").slice(0, 3000).map((l) => l.length > 4000 ? l.slice(0, 4000) + "… (line truncated)" : l);
        if (lines.length === 1 && lines[0] === "") lines = ["No text diff available"];
      } catch (e) { lines = [`Cannot show diff: ${e}`]; }
      if (this.rev !== rev) return;
      this.rows = diffRows(lines);
      this.longest = Math.max(0, ...this.rows.map((row) => displayColumns(row.text)));
      this.gutterChars = Math.max(4, String(Math.max(0, ...this.rows.map((row) => row.number ?? 0))).length);
      cx.notify();
    });
    cx.notify();
  }

  renderDiff() {
    const t = theme(), size = settings().font_size, gutter = Math.ceil(this.gutterChars * charWidth(size)) + 2;
    return v_flex().id("git-diff").size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13)
      .child(div().h(34).flex_none().px(14).flex().items_center().border_b(1).border_color(t.border).truncate().child(this.title || "Select a file in the log"))
      .child(div().flex_1().min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(size)
        .child(div().id("git-diff-x").size_full().overflow_x_scrollbar()
          .child(div().w_full().min_w(Math.max(300, this.longest * charWidth(size) + gutter + 20)).h_full().child(v_virtual_list("git-diff-rows", this.rows.length, rowHeight(size), (i) => String(i),
            (range) => this.rows.slice(range.start, range.end).map((row) => diffRow(row, t, size, gutter))).size_full())))
        .child(Scrollbar.vertical("git-diff-rows").viewport_from_layout().absolute().inset_0()));
  }

  // -- log pane ----------------------------------------------------------

  toggleHelp(cx) { shared.helpOpen = shared.helpOpen === false; cx.notify(); }

  // Keys that work in the panel last clicked, so the banner changes with it.
  helpBanner(t) {
    const hints = {
      commits: ["Commits", [["↑ ↓", "move"], ["PgUp PgDn", "jump 10"], ["Home End", "first / last"], ["Shift+↑ ↓", "select range"], ["Ctrl+click", "multi-select"], ["Enter", "open file diff"], ["Ctrl+A", "select all"], ["Ctrl+C", "copy hash"], ["Ctrl+F", "search"], ["Esc", "clear selection"]]],
      branches: ["Branches", [["↑ ↓", "move"], ["→", "expand"], ["←", "collapse"], ["Enter", "filter by branch"]]],
      files: ["Files", [["↑ ↓", "move"], ["→", "expand"], ["←", "collapse"], ["Enter", "open diff"]]],
    };
    const [label, keys] = hints[this.zone] ?? hints.commits;
    const kbd = (k) => div().flex_none().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.foreground).child(k);
    return h_flex().id("git-help").flex_none().min_h(32).px(12).py(5).gap(10).items_center().flex_wrap().border_t(1).border_color(t.border).bg(t.raised).text_size(11).text_color(t.dim)
      .child(div().flex_none().font_semibold().text_color(t.accent).child(`${label} keys`))
      .children(keys.map(([k, what]) => h_flex().flex_none().gap(5).items_center().child(kbd(k)).child(div().child(what))))
      .child(div().flex_1())
      .child(h_flex().flex_none().gap(5).items_center().child(kbd("?")).child(div().child("hide")))
      .child(div().id("help-close").flex_none().w(20).h(20).flex().items_center().justify_center().rounded(4).cursor_pointer().hover((s) => s.bg(t.hover)).tooltip("Hide")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => this.toggleHelp(cx)).child("✕"));
  }

  chip(ref, t) {
    const tag = ref.startsWith("tag: "), head = ref === "HEAD", remote = !tag && !head && ref.includes("/");
    const color = head ? t.accent : tag ? t.blocked : remote ? t.ansi4 ?? t.muted : t.ansi2;
    return div().flex_none().px(5).rounded(4).border_1().border_color(color).text_color(color).text_size(10).child(ref.replace(/^tag: /, ""));
  }

  askButton(label, width, run1) {
    const t = theme();
    return div().w(width).flex_none().flex().items_center().justify_center().py(2).rounded(5).bg(t.solid).text_color(t.solid_foreground).text_size(11).font_medium().cursor_pointer().hover((s) => s.bg(t.accent))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => { cx.stop_propagation(); run1(cx); }).child(label);
  }

  scrollBox(id, rows, handle) {
    return div().flex_1().min_h(0).relative()
      .child(v_flex().id(id).absolute().inset_0().overflow_y_scroll().p(6).gap(1).track_scroll(handle).children(rows))
      .child(Scrollbar.vertical(id).absolute().inset_0());
  }

  branchItems() {
    const q = this.search.trim().toLowerCase(), match = (n) => !q || n.toLowerCase().includes(q), rows = [];
    const group = (key, label, depth) => rows.push({ group: key, dirKey: key, label, depth });
    const leaf = (name, label, depth, current) => rows.push({ name, dirKey: null, label, depth, current });
    const open = (key) => q || !this.collapsed.has(key);
    if (match("HEAD")) leaf("HEAD", "HEAD (Current Branch)", 0, false);
    const local = this.refs.local.filter(match);
    if (local.length) { group("g:local", "Local", 0); if (open("g:local")) for (const n of local) leaf(n, n, 1, n === this.refs.head); }
    const remotes = Object.entries(this.refs.remote).map(([r, list]) => [r, list.filter((x) => match(x.name))]).filter(([, list]) => list.length);
    if (remotes.length) {
      group("g:remote", "Remote", 0);
      if (open("g:remote")) for (const [r, list] of remotes) {
        group(`g:remote:${r}`, r, 1);
        if (open(`g:remote:${r}`)) for (const x of list) leaf(x.name, x.label, 2, false);
      }
    }
    const tags = this.refs.tags.filter(match);
    if (tags.length) { group("g:tags", "Tags", 0); if (open("g:tags")) for (const n of tags) leaf(n, n, 1, false); }

    return rows;
  }

  branchRows(t) {
    const q = this.search.trim().toLowerCase();
    return this.branchItems().map((r, i) => {
      const base = h_flex().id(`br-${i}`).h(24).flex_none().px(8).gap(6).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
        .border_1().border_color(this.zone === "branches" && this.bCursor === i ? t.accent : "#00000000").child(div().w(r.depth * 14).flex_none());
      if (r.group) {
        const closed = !q && this.collapsed.has(r.group);
        return base.text_color(t.muted).on_click((_e, cx) => { this.zone = "branches"; this.bCursor = i; if (closed) this.collapsed.delete(r.group); else this.collapsed.add(r.group); cx.notify(); })
          .child(div().w(10).flex_none().text_size(10).child(closed ? "▸" : "▾")).child(div().truncate().child(r.label));
      }
      return base.when(this.filter === r.name, (e) => e.bg(t.selected)).when(r.current, (e) => e.font_semibold())
        .on_click((_e, cx) => { this.zone = "branches"; this.bCursor = i; this.setFilter(r.name, cx); }).child(div().w(10).flex_none()).child(div().min_w(0).truncate().child(r.label));
    });
  }

  branchPanel(t) {
    const name = this.root ? this.root.split("/").pop() : "No repository", many = this.repos.length > 1;
    return v_flex().w(BRANCHW).flex_none().h_full().min_h(0).border_r(1).border_color(t.border)
      .child(h_flex().id("git-repo").flex_none().h(30).px(12).gap(6).items_center().border_b(1).border_color(t.border).text_size(12).font_semibold()
        .when(many, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.nextRepo(cx)))
        .child(div().min_w(0).truncate().child(name)).child(div().flex_1())
        .when(many, (e) => e.child(div().flex_none().font_normal().text_size(11).text_color(t.dim).child(`${this.repos.indexOf(this.root) + 1}/${this.repos.length} ⇄`))))
      .child(h_flex().flex_none().h(40).p(6).gap(6).items_center()
        .child(div().id("branch-search").flex_1().min_w(0).h(28).px(8).flex().items_center().rounded(6).border_1().border_color(t.border).cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Input.new(this.input).h_full().text_size(12)))
        .child(div().id("git-refresh").w(28).h(28).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover))
          .tooltip(this.loading ? "Refreshing…" : "Refresh").accessibility_label("Refresh")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => this.reload(cx)).child(this.loading ? svg("mods/git-log/refresh.svg").size(15).spin(900) : svg("mods/git-log/refresh.svg").size(15)))
        .child(div().id("git-help-toggle").w(28).h(28).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover)).tooltip(shared.helpOpen === false ? "Show keyboard shortcuts (?)" : "Hide keyboard shortcuts (?)")
          .text_color(shared.helpOpen === false ? t.muted : t.accent).font_semibold().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => this.toggleHelp(cx)).child("?")))
      .child(this.scrollBox("git-branches", this.branchRows(t), this.branchScroll));
  }

  graphCell(i, t) {
    const g = this.graph.rows[i], cell = div().relative().flex_none().w(this.graph.width).h(ROWH);
    if (!g) return cell;
    const byColor = {};
    for (const [x1, y1, x2, y2, ci] of g.segs) (byColor[ci] ??= []).push([x1, y1, x2, y2]);
    for (const [ci, segs] of Object.entries(byColor)) {
      let path = PathBuilder.stroke(1.5);
      for (const [x1, y1, x2, y2] of segs) path = path.move_to(x1, y1).line_to(x2, y2);
      cell.child(globalThis.window.paint_path(path.build(), t[LANE_COLORS[ci]] ?? t.accent).absolute().top(0).left(0).size_full());
    }
    return cell.child(div().absolute().left(g.nodeX - 4).top(ROWH / 2 - 4).w(8).h(8).rounded(4).bg(t[LANE_COLORS[g.color]]));
  }

  commitRow(c, t, graph) {
    const refs = flatRefs(c.refs);
    return h_flex().id(`gc-${c.hash}`).w_full().h(ROWH).flex_none().px(8).gap(8).items_center().cursor_pointer()
      .when(this.sel === c.hash || this.multi.has(c.hash), (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover)).on_click((e, cx) => this.clickCommit(c, e.modifiers, cx))
      .when(graph, (e) => e.child(this.graphCell(c.idx, t)))
      .child(div().flex_1().min_w(0).truncate().child(c.subject))
      .child(h_flex().flex_none().gap(4).children(refs.slice(0, 3).map((r) => this.chip(r, t))).when(refs.length > 3, (e) => e.child(div().text_size(10).text_color(t.dim).child(`+${refs.length - 3}`))))
      .child(div().w(AUTHORW).flex_none().truncate().text_color(t.dim).child(c.author))
      .child(div().w(TIMEW).flex_none().text_color(t.dim).child(fmtTime(c.at)))
      .child(this.askButton("Ask agent", ASKW, (cx) => this.ask(`Review commit ${c.hash.slice(0, 8)} in ${this.root}: run git show ${c.hash}`, cx)));
  }

  // Plain click: one commit. Ctrl/Cmd+click toggles it in the set; Shift+click selects the range from
  // the commit whose details are open. The details panel always follows the last commit that was added.
  clickCommit(c, mods, cx) {
    this.zone = "commits";
    if (mods.shift && this.sel) {
      const shown = this.visibleCommits(), a = shown.findIndex((x) => x.hash === (this.anchor ?? this.sel)), b = shown.findIndex((x) => x.hash === c.hash);
      if (a >= 0 && b >= 0) { this.multi = new Set(shown.slice(Math.min(a, b), Math.max(a, b) + 1).map((x) => x.hash)); cx.notify(); return; }
    }
    this.anchor = c.hash;
    if (mods.control || mods.platform) {
      if (!this.multi.size && this.sel) this.multi.add(this.sel);
      if (this.multi.has(c.hash)) this.multi.delete(c.hash); else this.multi.add(c.hash);
      if (this.multi.has(c.hash)) this.pick(c, cx); else cx.notify();
      return;
    }
    this.multi = new Set();
    this.pick(c, cx);
  }

  // Moving by keyboard sets the selection at once but loads the details once the key rests: holding
  // an arrow would otherwise start five git processes per repeat.
  move(next, extend, cx) {
    const shown = this.visibleCommits(), c = shown[next];
    if (!c) return;
    const a = extend && this.anchor ? shown.findIndex((x) => x.hash === this.anchor) : -1;
    if (a >= 0) this.multi = new Set(shown.slice(Math.min(a, next), Math.max(a, next) + 1).map((x) => x.hash));
    else { this.multi = new Set(); this.anchor = c.hash; }
    this.sel = c.hash; this.pending = c;
    if (next === this.commits.length - 1 && shown.length === this.commits.length) this.loadMore(cx);
    this.commitScroll.scroll_to_item(next);
    cx.spawn(async (cx) => {
      await cx.sleep(120);
      if (this.pending === c) this.pick(c, cx);
    });
    cx.notify();
  }

  step(delta, extend, cx) {
    const shown = this.visibleCommits(), cur = shown.findIndex((c) => c.hash === this.sel);
    const next = cur < 0 ? (delta > 0 ? 0 : shown.length - 1) : Math.min(shown.length - 1, Math.max(0, cur + delta));
    this.move(next, extend, cx);
  }

  openFirstFile(cx) {
    const out = [];
    flatten(buildTree(this.cfiles), "", 0, new Set(), out);
    const f = this.cfiles.find((x) => x.path === this.selFile) ?? out.find((r) => r.kind === "file")?.f;
    if (f) this.openDiff(f, cx);
  }

  keyCommits(k, m, cx) {
    const last = this.visibleCommits().length - 1;
    if (k === "escape" && this.multi.size) { this.multi = new Set(); cx.notify(); }
    else if (k === "down") this.step(1, m.shift, cx);
    else if (k === "up") this.step(-1, m.shift, cx);
    else if (k === "pagedown") this.step(10, m.shift, cx);
    else if (k === "pageup") this.step(-10, m.shift, cx);
    else if (k === "home") this.move(0, m.shift, cx);
    else if (k === "end") this.move(last, m.shift, cx);
    else if (k === "enter") this.openFirstFile(cx);
    else if (k === "c" && (m.control || m.platform) && (this.sel || this.multi.size)) {
      this.copyHashes(this.multi.size > 1 ? this.commits.filter((c) => this.multi.has(c.hash)).map((c) => c.hash) : [this.sel], cx);
    }
    else if (k === "a" && (m.control || m.platform)) { this.multi = new Set(this.visibleCommits().map((c) => c.hash)); cx.notify(); }
    else return false;
    return true;
  }

  // Left/Right on a tree row: collapse or expand a folder, else go to the parent or first child.
  // Returns the cursor to move to, or null to stay.
  treeKey(k, items, cur, cx) {
    const it = items[cur], key = it.dirKey, closed = key !== null && this.collapsed.has(key);
    if (k === "right") {
      if (key !== null && closed) { this.collapsed.delete(key); cx.notify(); return cur; }
      return key !== null && items[cur + 1]?.depth > it.depth ? cur + 1 : null;
    }
    if (key !== null && !closed) { this.collapsed.add(key); cx.notify(); return cur; }
    for (let i = cur - 1; i >= 0; i--) if (items[i].dirKey !== null && items[i].depth < it.depth) return i;
    return null;
  }

  // Shared by the branch and file lists: arrows, paging, Home/End, tree keys, and Enter/Space on the row.
  keyTree(k, items, cursor, activate, cx) {
    const n = items.length;
    if (!n) return null;
    const cur = Math.min(cursor, n - 1);
    let to = k === "down" ? cur + 1 : k === "up" ? cur - 1 : k === "pagedown" ? cur + 10 : k === "pageup" ? cur - 10 : k === "home" ? 0 : k === "end" ? n - 1 : null;
    if (to === null) {
      if (k === "left" || k === "right") to = this.treeKey(k, items, cur, cx) ?? cur;
      else if (k === "enter" || k === "space" || k === " ") { activate(items[cur], cx); to = cur; }
      else return null;
    }
    return Math.min(n - 1, Math.max(0, to));
  }

  keyBranches(k, cx) {
    const to = this.keyTree(k, this.branchItems(), this.bCursor, (it, cx) => { if (it.group) this.toggleGroup(it.group, cx); else this.setFilter(it.name, cx); }, cx);
    if (to === null) return false;
    this.bCursor = to; this.branchScroll.scroll_to_item(to); cx.notify();
    return true;
  }

  keyFiles(k, cx) {
    const to = this.keyTree(k, this.fileItems(), this.fCursor, (it, cx) => { if (it.kind === "dir") this.toggleGroup(it.path, cx); else this.openDiff(it.f, cx); }, cx);
    if (to === null) return false;
    this.fCursor = to; this.fileScroll.scroll_to_item(to); cx.notify();
    return true;
  }

  toggleGroup(key, cx) {
    if (this.collapsed.has(key)) this.collapsed.delete(key); else this.collapsed.add(key);
    cx.notify();
  }

  onKey(e, cx) {
    const k = e.key, m = e.modifiers;
    if (this.typing) {
      if (k === "escape") { this.handle.focus(); cx.stop_propagation(); }
      return;
    }
    let done = true;
    if (k === "escape" && this.menu) { this.menu = null; cx.notify(); }
    else if (k === "?" || (k === "/" && m.shift)) this.toggleHelp(cx);
    else if (k === "f" && (m.control || m.platform)) this.qInput.focus();
    else done = this.zone === "branches" ? this.keyBranches(k, cx) : this.zone === "files" ? this.keyFiles(k, cx) : this.keyCommits(k, m, cx);
    if (done) cx.stop_propagation();
  }

  // One hash from the details panel or Ctrl+C; with several commits selected, one full hash per line.
  copyHashes(hashes, cx) {
    if (!hashes.length) return;
    cx.write_to_clipboard(hashes.join("\n"));
    this.copied = hashes[0]; this.note = null;
    this.sent = hashes.length > 1 ? `Copied ${hashes.length} hashes` : null;
    cx.spawn(async (cx) => {
      await cx.sleep(1500);
      if (this.copied === hashes[0]) { this.copied = null; this.sent = null; cx.notify(); }
    });
    cx.notify();
  }

  askMulti(cx) {
    const picked = this.commits.filter((c) => this.multi.has(c.hash)).slice(0, 20);
    const list = picked.map((c) => `${c.hash.slice(0, 8)} "${c.subject}"`).join("; ");
    this.ask(`Review these ${picked.length} commits in ${this.root} (newest first): ${list}. Run git show on each.`, cx);
  }

  selectionBar(t) {
    return h_flex().flex_none().h(36).px(10).gap(8).items_center().border_b(1).border_color(t.border).bg(t.raised).text_size(12)
      .child(div().flex_1().min_w(0).truncate().child(`${this.multi.size} commits selected`))
      .child(div().id("multi-copy").flex_none().px(8).py(2).rounded(5).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover)).tooltip("Copy hashes, one per line")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => { cx.stop_propagation(); this.copyHashes(this.commits.filter((c) => this.multi.has(c.hash)).map((c) => c.hash), cx); }).child("Copy hashes"))
      .child(this.askButton(`Ask agent (${Math.min(this.multi.size, 20)})`, 120, (cx) => this.askMulti(cx)))
      .child(div().id("multi-clear").flex_none().px(8).py(2).rounded(5).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => { cx.stop_propagation(); this.multi = new Set(); cx.notify(); }).child("Clear"));
  }

  // The graph is laid out for the whole list, so loading more re-reads the log with a larger -n
  // instead of using --skip.
  hasMore() { return this.commits.length >= this.limit; }

  loadMore(cx) {
    if (this.loadingMore || !this.hasMore()) return;
    this.loadingMore = true; this.limit += PAGE; cx.notify();
    cx.spawn(async (cx) => {
      try { await this.loadLog(); this.error = null; }
      catch (e) { this.limit -= PAGE; this.error = `Cannot load more commits: ${e}`; }
      this.loadingMore = false;
      cx.notify();
    });
  }

  visibleCommits() { return this.commits; }

  toggleMenu(key, cx) {
    // The press that closes a menu via mouse_down_out would otherwise reopen it on the button's click.
    if (this.menu === key || (this.menu === null && Date.now() - this.menuClosedAt < 200 && this.menuLast === key)) { this.menu = null; }
    else this.menu = key;
    cx.notify();
  }

  dropButton(label, value, key, t) {
    const on = value !== null;
    return h_flex().id(`drop-${key}`).flex_none().h(28).px(10).gap(6).items_center().rounded(6).border_1().border_color(on ? t.accent : t.border).text_size(12).cursor_pointer()
      .when(on, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover)).on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => this.toggleMenu(key, cx))
      .child(div().max_w(130).truncate().child(value ?? label)).child(div().text_size(10).text_color(t.dim).child("▾"));
  }

  menuBox(t) {
    const kind = this.menu;
    let items, current;
    if (kind === "branch") {
      items = [{ label: "All branches", value: null }, { label: "HEAD (Current Branch)", value: "HEAD" }, ...this.refs.local.map((n) => ({ label: n, value: n })),
        ...Object.values(this.refs.remote).flat().map((x) => ({ label: x.name, value: x.name })), ...this.refs.tags.map((n) => ({ label: `tag: ${n}`, value: n }))];
      current = this.filter;
    } else if (kind === "user") {
      items = [{ label: "All users", value: null }, ...this.authors.map((n) => ({ label: n, value: n }))];
      current = this.author;
    } else {
      items = [{ label: "Auto (focused or most recent)", value: null },
        ...agents().map((a) => ({ label: `${agentName(a)} · ${a.space_name} / ${a.tab_name} · ${a.status}`, value: a.address }))];
      current = shared.agentPick ?? null;
    }
    const choose = (value, cx) => {
      if (kind === "branch") this.applyFilter(value, cx);
      else if (kind === "user") { this.author = value; this.menu = null; this.refilter(cx); }
      else { shared.agentPick = value; this.menu = null; cx.notify(); }
    };
    return v_flex().id("git-menu").absolute().top(42).right(8).w(kind === "agent" ? 360 : 240).max_h(320).overflow_y_scroll().p(4).gap(1).rounded(8).bg(t.raised).border_1().border_color(t.border)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_mouse_down_out((_e, cx) => { this.menuLast = this.menu; this.menu = null; this.menuClosedAt = Date.now(); cx.notify(); })
      .children(items.map((it, i) => h_flex().id(`menu-${i}`).h(26).flex_none().px(10).items_center().rounded(5).text_size(12).cursor_pointer().hover((s) => s.bg(t.hover))
        .when(it.value === current, (e) => e.bg(t.selected))
        .on_click((_e, cx) => choose(it.value, cx))
        .child(div().min_w(0).truncate().child(it.label))));
  }

  toolbar(t, shown) {
    const filtered = this.isFiltered(), picked = shared.agentPick ? agents().find((a) => a.address === shared.agentPick) : null;
    return h_flex().flex_none().h(40).px(8).gap(6).items_center().border_b(1).border_color(t.border)
      .child(div().id("commit-search").flex_1().min_w(0).h(28).px(8).flex().items_center().rounded(6).border_1().border_color(t.border).cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(Input.new(this.qInput).h_full().text_size(12)))
      .when(filtered, (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child(this.searching ? "Searching…" : `${shown}${this.hasMore() ? "+" : ""} found`)))
      .child(this.dropButton("Branch", this.filter, "branch", t)).child(this.dropButton("User", this.author, "user", t))
      .child(this.dropButton("Agent: auto", picked ? agentName(picked) : null, "agent", t));
  }

  loadMoreRow(t) {
    return h_flex().id("load-more").flex_none().h(40).items_center().justify_center().gap(8).text_size(12).text_color(this.loadingMore ? t.dim : t.accent)
      .when(!this.loadingMore, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.loadMore(cx)))
      .child(`${this.commits.length} commits loaded`).child(div().child(this.loadingMore ? "Loading…" : `Load ${PAGE} more`));
  }

  // Not a virtual list: those forbid click handlers inside rows, and every row has an Ask button.
  // The graph is skipped while filtering: it is laid out for the whole list, so lanes would dangle.
  commitPanel(t) {
    const shown = this.visibleCommits(), filtered = this.isFiltered();
    const rows = this.error ? [div().p(12).text_color(t.dim).child(this.error)]
      : !this.commits.length ? [div().p(12).text_color(t.dim).child(this.loading || this.searching ? "Loading commits…" : filtered ? "No matching commits" : "No commits")]
        : !shown.length ? [div().p(12).text_color(t.dim).child("No matching commits")]
          : [...shown.map((c) => this.commitRow(c, t, !filtered)), ...(this.hasMore() ? [this.loadMoreRow(t)] : [])];
    return v_flex().flex_1().min_w(0).h_full().min_h(0).relative()
      .child(this.toolbar(t, shown.length))
      .when(Boolean(this.note || this.sent), (e) => e.child(div().flex_none().px(12).py(4).text_size(11).border_b(1).border_color(t.border).text_color(this.note ? t.ansi1 : t.dim).child(this.note || this.sent)))
      .when(this.multi.size > 1, (e) => e.child(this.selectionBar(t)))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("git-commits").absolute().inset_0().overflow_y_scroll().track_scroll(this.commitScroll).children(rows))
        .child(Scrollbar.vertical("git-commits").absolute().inset_0()))
      .when(this.menu !== null, (e) => e.child(this.menuBox(t)));
  }

  fileItems() {
    const out = [];
    flatten(buildTree(this.cfiles), "", 0, this.collapsed, out);
    return out;
  }

  fileRows(t) {
    return this.fileItems().map((r, i) => {
      const row = h_flex().id(`gf-${i}`).h(26).flex_none().px(8).gap(6).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
        .border_1().border_color(this.zone === "files" && this.fCursor === i ? t.accent : "#00000000").child(div().w(r.depth * 14).flex_none());
      if (r.kind === "dir") {
        const closed = this.collapsed.has(r.path);
        return row.on_click((_e, cx) => { this.zone = "files"; this.fCursor = i; if (closed) this.collapsed.delete(r.path); else this.collapsed.add(r.path); cx.notify(); })
          .child(div().w(10).flex_none().text_size(10).text_color(t.muted).child(closed ? "▸" : "▾")).child(div().min_w(0).truncate().child(r.label))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(`${r.count} ${r.count === 1 ? "file" : "files"}`));
      }
      const f = r.f;
      return row.when(this.selFile === f.path, (e) => e.bg(t.selected)).on_click((_e, cx) => { this.zone = "files"; this.fCursor = i; this.openDiff(f, cx); })
        .child(div().w(10).flex_none().text_size(11).text_color(f.status === "A" ? t.ansi2 : f.status === "D" ? t.ansi1 : t.blocked).child(f.status))
        .child(div().flex_1().min_w(0).truncate().child(f.name))
        .when(f.add > 0, (e) => e.child(div().flex_none().text_size(10).text_color(t.ansi2).child(`+${f.add}`)))
        .when(f.del > 0, (e) => e.child(div().flex_none().text_size(10).text_color(t.ansi1).child(`-${f.del}`)))
        .child(this.askButton("Ask", 40, (cx) => this.ask(`Review ${f.path} in commit ${this.sel.slice(0, 8)} (${this.root}): run git show ${this.sel} -- ${f.path}`, cx)));
    });
  }

  detailBox(t) {
    const d = this.detail;
    const content = !d ? div().text_color(t.dim).child("Select a commit")
      : v_flex().gap(8)
        .child(div().font_semibold().text_size(14).child(d.subject))
        .when(Boolean(d.body), (e) => e.child(div().text_size(12).text_color(t.muted).child(d.body)))
        .child(h_flex().flex_wrap().gap(4).text_size(12).text_color(t.dim)
          .child(h_flex().id("copy-hash").gap(4).px(5).rounded(4).border_1().border_color(t.border).cursor_pointer().hover((s) => s.bg(t.hover)).tooltip("Copy full hash")
            .on_click((_e, cx) => this.copyHashes([d.hash], cx))
            .child(div().text_color(t.foreground).child(d.hash.slice(0, 8))).child(div().text_size(10).text_color(this.copied === d.hash ? t.ansi2 : t.dim).child(this.copied === d.hash ? "Copied" : "Copy")))
          .child(div().child(d.author)).child(div().text_color(t.accent).child(`<${d.email}>`))
          .child(div().child(`on ${timeParts(d.at).date} at ${timeParts(d.at).time}`)))
        .when(d.refs.length > 0, (e) => e.child(h_flex().flex_wrap().gap(6).children(d.refs.map((r) => this.chip(r, t)))))
        .child(div().text_size(12).text_color(t.muted).child(`In ${d.branches.length} ${d.branches.length === 1 ? "branch" : "branches"}: ${d.branches.slice(0, 8).join(", ")}${d.branches.length > 8 ? ", …" : ""}`))
        ;
    return div().h(260).flex_none().relative().border_t(1).border_color(t.border)
      .child(v_flex().id("git-detail").absolute().inset_0().overflow_y_scroll().p(12).child(content))
      .child(Scrollbar.vertical("git-detail").absolute().inset_0());
  }

  detailPanel(t) {
    return v_flex().w(DETAILW).flex_none().h_full().min_h(0).border_l(1).border_color(t.border)
      .child(div().flex_none().h(32).px(14).flex().items_center().text_size(12).text_color(t.dim).child(this.sel ? `${this.cfiles.length} ${this.cfiles.length === 1 ? "file" : "files"} changed` : "No commit selected"))
      .child(this.scrollBox("git-files", this.fileRows(t), this.fileScroll))
      .child(this.detailBox(t));
  }

  render(cx) {
    if (this.isDiff) return this.renderDiff();
    const t = theme();
    return v_flex().id("git-log").size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13)
      .track_focus(this.handle).on_key_down((e, cx) => this.onKey(e, cx)).on_mouse_down("left", () => this.handle.focus())
      .child(h_flex().w_full().flex_1().min_h(0).child(this.branchPanel(t)).child(this.commitPanel(t)).child(this.detailPanel(t)))
      .when(shared.helpOpen !== false, (e) => e.child(this.helpBanner(t)));
  }
}
