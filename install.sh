#!/usr/bin/env bash
# Install the GitHub issues and pull request panel as a Herdr app mod.
#
# Clone this repo into the Herdr mods folder first, then run the script:
#
#   git clone https://github.com/joe-p/herdr-app-gh ~/.config/herdr-app/mods/gh-prs
#   ~/.config/herdr-app/mods/gh-prs/install.sh
#
#   ./install.sh                    add a right panel, bind cmd-shift-g
#   ./install.sh --no-key           ...without touching keys.json
#   ./install.sh --no-layout        ...without touching the layout
#   GH_PRS_KEY=cmd-shift-r ./install.sh
#   GH_PRS_LAYOUT=my-layout ./install.sh
#
# This script does not copy or symlink anything: the checkout in the mods
# folder is the mod, and Herdr hot-reloads it on save. The layout gets a hidden
# block beside the existing right panel. The key runs layout.toggle, an app
# command, so it also opens the panel the first time (when the mod has not
# started yet). Re-run after pulling changes; it is idempotent.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
app_home="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
mods_dir="$app_home/mods"
mod_name="$(basename "$here")"
dest="$here"
key="${GH_PRS_KEY:-cmd-shift-g}"
layout_name="${GH_PRS_LAYOUT:-main}"
no_key=0
no_layout=0

for arg in "$@"; do
  case "$arg" in
    --no-key) no_key=1 ;;
    --no-layout) no_layout=1 ;;
    -h|--help)
      sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "error: unknown argument: $arg" >&2
      exit 2
      ;;
  esac
done

if ! command -v herdr-app >/dev/null 2>&1; then
  echo "error: herdr-app is not on PATH; install the Herdr app first." >&2
  exit 1
fi
if [ ! -d "$app_home" ]; then
  echo "error: $app_home does not exist; start Herdr once so it writes its config." >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1; then
  echo "error: node is required to update the layout and keymap." >&2
  exit 1
fi
if [ -L "$here" ]; then
  echo "error: $here is a symlink. Clone the repo directly into $mods_dir so Herdr can hot-reload it." >&2
  exit 1
fi
if [ ! -f "$here/mod.json" ]; then
  echo "error: $here/mod.json is missing; run this script from the mod checkout." >&2
  exit 1
fi
case "$here" in
  "$mods_dir"/*) ;;
  *)
    echo "error: this checkout is not in $mods_dir." >&2
    echo "Clone it there first, then re-run:" >&2
    echo "  git clone https://github.com/joe-p/herdr-app-gh \"$mods_dir/gh-prs\"" >&2
    exit 1
    ;;
  esac
echo "using the mod checkout at $dest"

node_id="$mod_name"
layout_file="$app_home/layouts/$layout_name.json"
if [ "$no_layout" -eq 0 ]; then
  if [ ! -f "$layout_file" ]; then
    echo "error: $layout_file does not exist. Set GH_PRS_LAYOUT, or use --no-layout." >&2
    exit 1
  fi
  node_id="$(node - "$layout_file" "$mod_name" <<'NODE'
const fs = require("fs");
const file = process.argv[2];
const mod = process.argv[3];
const root = JSON.parse(fs.readFileSync(file, "utf8"));

function find(node, predicate) {
  if (!node || typeof node !== "object") return null;
  if (predicate(node)) return node;
  for (const child of node.children ?? []) {
    const found = find(child, predicate);
    if (found) return found;
  }
  return null;
}
function findMod(node) {
  return find(node, (candidate) => candidate.content?.mod === mod);
}

const existing = findMod(root);
if (existing) {
  console.log(existing.id || mod);
  process.exit(0);
}

const workBody =
  find(root, (node) => node.id === "work-body") ??
  find(
    root,
    (node) =>
      node.type === "row" &&
      Array.isArray(node.children) &&
      node.children.some((child) => child.id === "panel"),
  );
if (!workBody || !Array.isArray(workBody.children)) {
  console.error(
    `Could not find a row with the right panel (id "panel") in ${file}. ` +
      `Add the ${mod} block by hand, or re-run with --no-layout.`,
  );
  process.exit(2);
}

const panelAt = workBody.children.findIndex((child) => child.id === "panel");
const block = {
  id: mod,
  type: "block",
  hidden: true,
  size: { px: 368 },
  min: 280,
  max: 900,
  content: { mod },
};
if (panelAt >= 0) workBody.children.splice(panelAt + 1, 0, block);
else workBody.children.push(block);

const backup = `${file}.bak-${mod}`;
if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);
const temporary = `${file}.tmp-${mod}`;
fs.writeFileSync(temporary, `${JSON.stringify(root, null, 2)}\n`);
fs.renameSync(temporary, file);
console.log(block.id);
NODE
)"
  echo "layout block \"$node_id\" in $layout_file (hidden; the key shows it)"
else
  echo "skipped the layout; assuming a layout block with id \"$node_id\""
fi

if [ "$no_key" -eq 0 ]; then
  if [ -f "$app_home/keys.json" ]; then
    node - "$app_home/keys.json" "$key" "$node_id" <<'NODE'
const fs = require("fs");
const [file, key, id] = process.argv.slice(2);
const keys = JSON.parse(fs.readFileSync(file, "utf8"));
const global = (keys.global ??= {});
const current = global[key];
const wanted = { command: "layout.toggle", args: { id } };

const same =
  current &&
  typeof current === "object" &&
  current.command === "layout.toggle" &&
  current.args?.id === id;

if (same) {
  console.log(`already bound: ${key} -> layout.toggle ${id}`);
} else if (current === undefined) {
  global[key] = wanted;
  fs.writeFileSync(file, `${JSON.stringify(keys, null, 2)}\n`);
  console.log(`bound ${key} -> layout.toggle ${id}`);
} else {
  console.log(`left ${key} alone: it is already bound. Set GH_PRS_KEY to use another key.`);
}
NODE
  else
    echo "no keys.json yet; bind a key to {\"command\":\"layout.toggle\",\"args\":{\"id\":\"$node_id\"}}"
  fi
fi

herdr-app check "$dest"
echo "done. Press the key to show the GitHub panel, or use the palette: \"GitHub issues & pull requests\"."
