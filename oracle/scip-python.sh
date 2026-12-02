#!/usr/bin/env bash
# SCIP-index a Python repo with its own packages resolvable: index a copy of
# the tracked files with a pyrightconfig.json adding `src/` (and the root) to
# extraPaths and pointing at the repo's .venv when it has one, so a src-layout
# package's imports resolve instead of becoming unresolved locals. A clone has no
# .venv (it is untracked): run.sh gives the source checkout's as the third argument.
# The venv is read in place, never copied or linked among the indexed files.
# Usage: scip-python.sh <repo dir> <out.scip> [venv dir]
set -euo pipefail
repo=$(cd "$1" && pwd)
out=$2
venv=${3:-$repo/.venv}
tools=$(node "$(cd "$(dirname "$0")/.." && pwd)/lib/config.ts" tools)
work=$(mktemp -d -p "${TMPDIR:-/tmp}" scip-py.XXXXXX)
trap 'rm -rf "${work:?}"' EXIT
(cd "$repo" && git ls-files -z) | rsync -a --from0 --files-from=- "$repo/" "$work/"
venv_line='' extra='"src", "."'
if [ -d "$venv" ]; then
  venv_line="\"venvPath\": \"$(cd "$(dirname "$venv")" && pwd)\", \"venv\": \"$(basename "$venv")\","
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
nice -n 10 "$tools/node_modules/.bin/scip-python" index . --project-name "$(basename "$repo")" --project-version 0 --output "$out"
