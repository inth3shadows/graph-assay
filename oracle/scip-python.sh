#!/usr/bin/env bash
# SCIP-index a Python repo with its own packages resolvable: index a copy of
# the tracked files with a pyrightconfig.json adding `src/` (and the root) to
# extraPaths and pointing at the repo's .venv when it has one, so a src-layout
# package's imports resolve instead of becoming unresolved locals. A clone has no
# .venv (it is untracked): run.sh gives the source checkout's as the third argument.
# The venv is read in place, never copied or linked among the indexed files.
# scip-python runs under the subjects' isolation (oracle/sandboxed.ts; SECURITY.md): no network, and under
# docker only the copy, the venv, the directories its path files name and the tool's install readable.
# Usage: scip-python.sh <repo dir> <out.scip> [venv dir]
set -euo pipefail
repo=$(cd "$1" && pwd)
out=$2
venv=${3:-$repo/.venv}
qa=$(cd "$(dirname "$0")/.." && pwd)
tools=$(node "$qa/lib/config.ts" tools)
work=$(mktemp -d -p "${TMPDIR:-/tmp}" scip-py.XXXXXX)
box=$(mktemp -d -p "${TMPDIR:-/tmp}" scip-py-box.XXXXXX)
trap 'rm -rf "${work:?}" "${box:?}"' EXIT
mkdir "$box/out" "$box/home"
node_bin=$(command -v node); node_bin=$(cd "$(dirname "$node_bin")" && pwd -P)/$(basename "$node_bin")
# what pyright reads besides the copy: the venv and the directories its path files name (a system
# directory stays the image's own)
ro=(--ro "$work" --ro "$tools" --ro "$box/environment.json")
(cd "$repo" && git ls-files -z) | rsync -a --from0 --files-from=- "$repo/" "$work/"
venv_line='' extra='"src", "."'
if [ -d "$venv" ]; then
  venv_line="\"venvPath\": \"$(cd "$(dirname "$venv")" && pwd)\", \"venv\": \"$(basename "$venv")\","
  ro+=(--ro "$venv")
  # An editable install of the project itself (a path file naming a directory of the checkout the venv sits
  # in, `python/` for a `python/mypkg` layout) would resolve the project's own imports to that checkout,
  # outside the indexed copy. The copy's same directory goes first in extraPaths, which pyright searches
  # before site-packages.
  root=$(cd "$(dirname "$venv")" && pwd -P)
  for f in "$venv"/lib*/python*/site-packages/*.pth; do
    [ -f "$f" ] || continue
    while IFS= read -r p || [ -n "$p" ]; do
      case $p in ''|'#'*|import*) continue ;; esac
      case $p in /*) ;; *) p=$(dirname "$f")/$p ;; esac
      [ -d "$p" ] || continue
      p=$(cd "$p" 2>/dev/null && pwd -P) || continue
      case $p in /|/bin|/bin/*|/sbin|/sbin/*|/lib|/lib/*|/lib64|/lib64/*|/usr|/usr/*|/etc|/etc/*|/tmp) ;; *) ro+=(--ro "$p") ;; esac
      case "$p/" in "$root/"?*) ;; *) continue ;; esac
      rel=${p#"$root"/}
      case $rel in *'"'*|*'\'*) continue ;; esac
      if [ -d "$work/$rel" ]; then extra="\"$rel\", $extra"; fi
    done < "$f" 2>/dev/null || true
  done
fi
cat > "$work/pyrightconfig.json" <<EOF
{ $venv_line "extraPaths": [$extra] }
EOF
cd "$work"
# scip-python asks the first pip3 (or pip) and python3 (or python) on PATH which packages are installed:
# that runs here, on the host, with its own script, and the sandboxed indexer reads the answer (--environment).
pip=$(command -v pip3 || command -v pip) || { echo "scip-python.sh: no pip3 or pip on PATH (scip-python needs one)" >&2; exit 1; }
py=$(command -v python3 || command -v python) || { echo "scip-python.sh: no python3 or python on PATH" >&2; exit 1; }
listed=$("$pip" list --format=json) || { echo "scip-python.sh: $pip list failed" >&2; exit 1; }
names=()
while IFS= read -r n; do names+=("$n"); done < <(printf '%s' "$listed" | node -e 'for (const p of JSON.parse(require("fs").readFileSync(0, "utf8"))) console.log(p.name)')
(cd "$box" && "$py" "$qa/oracle/scip-python-env.py" ${names[@]+"${names[@]}"} > "$box/environment.json")
node "$qa/oracle/sandboxed.ts" --nice --memory "${ORACLE_INDEX_MEMORY:-16g}" "${ro[@]}" --rw "$box/out" --rw "$box/home" --env "HOME=$box/home" -- \
  "$node_bin" "$tools/node_modules/.bin/scip-python" index . --project-name "$(basename "$repo")" --project-version 0 --environment "$box/environment.json" --output "$box/out/index.scip"
mv "$box/out/index.scip" "$out"
