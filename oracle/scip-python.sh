#!/usr/bin/env bash
# SCIP-index a Python repo with its own packages resolvable: index a copy of
# the tracked files with a pyrightconfig.json adding `src/` (and the root) to
# extraPaths and pointing at the repo's .venv when it has one, so a src-layout
# package's imports resolve instead of becoming unresolved locals. A clone has no
# .venv (it is untracked): run.sh gives the source checkout's as the third argument.
# The venv is read in place, never copied or linked among the indexed files.
# scip-python runs isolated (oracle/sandboxed.ts; SECURITY.md): under bwrap the host's Python, pip and
# packages read-only, no network, and of $HOME and /tmp only the copy, the venv, the directories its path
# files name, the user's site-packages and the tool's install readable.
# Usage: scip-python.sh <repo dir> <out.scip> [venv dir]
set -euo pipefail
repo=$(cd "$1" && pwd)
out=$2
venv=${3:-$repo/.venv}
case $venv in /*) ;; *) venv=$PWD/$venv ;; esac # absolute before the cd below, `..` kept
qa=$(cd "$(dirname "$0")/.." && pwd)
tools=$(node "$qa/lib/config.ts" tools)
# the npm tools' tree: oracle/run.sh's (ORACLE_NPM_TREE), else this checkout's lock's (lib/npm-tree.ts, #173)
npm_tree=$(node "$qa/lib/npm-tree.ts")
# under TMPDIR (its real path), or /tmp when TMPDIR is relative, missing, or somewhere the sandbox never
# binds (/run, /proc, /dev, /sys)
tmp=/tmp
case ${TMPDIR:-} in /*) if t=$(cd "$TMPDIR" 2>/dev/null && pwd -P); then tmp=$t; fi ;; esac
case "$tmp/" in /run/*|/var/run/*|/proc/*|/dev/*|/sys/*) tmp=/tmp ;; esac
work=$(mktemp -d -p "$tmp" scip-py.XXXXXX)
box=$(mktemp -d -p "$tmp" scip-py-box.XXXXXX)
# the indexer can lock a dir in $box: dirs only get the owner bits back, as a file there can be a hard link to one elsewhere
trap 'PATH=/usr/bin:/bin find "${box:?}" -type d ! -perm -700 -execdir chmod u+rwx -- {} \; 2>/dev/null || true; rm -rf "${work:?}" "${box:?}"' EXIT
mkdir "$box/out"
node_bin=$(readlink -f "$(command -v node)")
# what scip-python reads besides the copy: the venv, the directories its path files name, and the first pip3
# and python3 on PATH, which it asks which packages are installed: each one's directory, and the prefixes
# and user site-packages directory of its interpreter (pip's from its #! line), as that interpreter reports
# them: run isolated (-I) and without site processing (-S), so no path file's code runs on the host
ro=(--ro "$work" --ro "$tools" --ro "$(dirname "$node_bin")")
for c in pip3 pip python3 python; do
  p=$(command -v "$c") || continue
  ro+=(--ro "$(dirname "$p")" --ro "$(dirname "$(readlink -f "$p")")")
  interp=$p
  case $c in pip*)
    interp=$(head -1 "$p" | sed -n 's/^#![[:space:]]*\([^[:space:]]*\).*/\1/p')
    case $interp in */env) interp=$(command -v "$(head -1 "$p" | awk '{print $2}')") || continue ;; esac ;;
  esac
  case ${interp##*/} in python*) ;; *) continue ;; esac
  [ -x "$interp" ] || continue
  while IFS= read -r q; do [ -n "$q" ] && ro+=(--ro "$q"); done < <(cd / && "$interp" -I -S -c 'import site, sys; print(sys.prefix); print(sys.base_prefix); print(site.getusersitepackages())' 2>/dev/null)
done
# a directory without .git that is laid out like a git repository is not one, and one with a .git
# may name programs to run (SAFE_GIT, lib/sandbox.ts)
(cd "$repo" && git -c safe.bareRepository=explicit -c core.fsmonitor=false -c core.hooksPath=/dev/null ls-files -z) | rsync -a --from0 --files-from=- "$repo/" "$work/"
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
      ro+=(--ro-extra "$p")
      p=$(cd "$p" 2>/dev/null && pwd -P) || continue
      case "$p/" in "$root/"?*) ;; *) continue ;; esac
      rel=${p#"$root"/}
      case $rel in *'"'*|*'\'*) continue ;; esac
      if [ -d "$work/$rel" ]; then extra="\"$rel\", $extra"; fi
    done < "$f" 2>/dev/null || true
  done
fi
# the copy keeps the repository's links: one tracked under this name is replaced, never written through
rm -f "$work/pyrightconfig.json"
cat > "$work/pyrightconfig.json" <<EOF
{ $venv_line "extraPaths": [$extra] }
EOF
cd "$work"
node "$qa/oracle/sandboxed.ts" --nice --memory "${ORACLE_INDEX_MEMORY:-16g}" "${ro[@]}" --rw "$box/out" -- \
  "$node_bin" "$tools/$npm_tree/node_modules/.bin/scip-python" index . --project-name "$(basename "$repo")" --project-version 0 --output "$box/out/index.scip"
{ [ -f "$box/out/index.scip" ] && [ ! -L "$box/out/index.scip" ]; } || { echo "scip-python.sh: no SCIP index (or not a plain file)" >&2; exit 1; }
mv "$box/out/index.scip" "$out"
