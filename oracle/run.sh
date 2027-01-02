#!/usr/bin/env bash
# Index one repo with codegraph and with SCIP, then run the oracle on the pair.
# Usage: oracle/run.sh <name> <src repo> <ts|python|go|jvm|rust> [ts project dirs...]
#   go:  scip-go at the repo root (needs go.mod there and `go` on PATH)
#   jvm: scip-java in Docker (oracle/scip-java.sh); it BUILDS the project (Maven/Gradle)
#   rust: rust-analyzer in Docker (oracle/scip-rust.sh); it BUILDS the project (Cargo)
# scip-typescript, scip-go and scip-python run isolated (oracle/sandboxed.ts; SECURITY.md): under bwrap the
# host's toolchain read-only, no network, and of $HOME only what each indexer needs readable (SECURITY.md),
# a fresh output dir writable ($HOME and /tmp empty scratch). Go modules are downloaded first, on the host.
#
# The repo is cloned at its HEAD commit (uncommitted changes are not seen).
# SCIP indexes are cached by (name, HEAD sha, language, project dirs, SCIP tool version, for TS and Python the npm
# tree that indexer comes from (ORACLE_NPM_TREE: a lock change that moves no pin is another key, #173), the TS covering or
# inferred project, the Python venv, oracle/scip-python.sh's hash, the list of tool config files oracle/mask.ts
# removed, for JVM repos the build tool and Maven arguments oracle/scip-java.sh passes, and for Rust the hash of
# oracle/scip-rust.sh, its Dockerfile and oracle/rust-load.ts), so a re-run against a new codegraph build only re-indexes codegraph.
#
# Env:
#   CGQA_SUBJECT       subject to test: codegraph (default) or any lib/subjects/names.ts name; work dir w-<name>[-<subject>].
#                      `none` runs the reference alone (#108): no tool is looked up or run, and the oracle scores an empty
#                      snapshot, so every call the reference knows is a miss; work dir w-<name>-reference
#   CODEGRAPH_BUILD    codegraph.js to test   (default: lib/config.ts codegraphBuild)
#   CGQA_BUILD         a non-codegraph subject's build (default: the subject's own)
#   ORACLE_STEP        half of a run, for a tool that indexes in one container and is scored in another (#388). `index` runs the
#                      tool and leaves in its work dir snapshot.json, subject-failed (why, when it failed) and, last,
#                      indexed-commit; the reference is not looked at. `score` runs no tool and no indexer: it keeps only those
#                      files and the index's logs, clones the repository again, and needs the reference's index in the cache.
#                      Unset: both, in one go. Not with CGQA_SUBJECT=none
#   ORACLE_WORK        work dirs, w-<name>/   (default ${XDG_CACHE_HOME:-~/.cache}/graph-assay/oracle/work)
#   ORACLE_SCIP_CACHE  cached .scip files     (default ${XDG_CACHE_HOME:-~/.cache}/graph-assay/oracle/scip)
#   ORACLE_TOOLS       scip-typescript/python/go install (default: lib/config.ts tools); scip-typescript, scip-python
#                      and the TypeScript the oracle loads come from its npm-<hash> tree for this checkout's lock
#                      (lib/npm-tree.ts, tools/setup-oracle-tools.sh), resolved once and exported as ORACLE_NPM_TREE
#   ORACLE_GOMODCACHE  Go modules scip-go reads offline (default: lib/config.ts goModCache)
#   CGQA_GO_MODULES    with CGQA_SUBJECT=none on a Go repository (#108): `fetch` only downloads its modules and toolchain, and exits 3
#                      when one does not come; `cached` reads that cache and asks nobody. Unset: one download, then the index
#   ORACLE_INDEX_MEMORY  each SCIP indexer's memory limit (systemd user scope; default 16g)
#   ORACLE_JVM_BUILD_TOOL  scip-java's --build-tool (maven, gradle, ...; default: its own pick, maven when both)
#   ORACLE_SCORE_SECONDS, ORACLE_SCORE_HEAP  a time limit (seconds) and a heap limit (MB) for each run of the oracle, one graph and one
#                      half of the scoring at a time (#388). A graph on which it passes one is a failure of the tool, when it finishes
#                      on an empty graph. Unset: none
#   GRAPH_ASSAY_INDEX_RO  folders outside the checkout (`:` between them) that the indexers may read under bwrap. What an install leads to elsewhere
#                      is not opened to them: the run names it, and the results record it (notOpened)
#   ORACLE_NO_INDEX_ISOLATION  why the caller could not tell how an indexer is isolated here (tools/reference.ts asked): it is not asked again, and none starts
#   GRAPH_ASSAY_ONE_CONTAINER=1  set by the reproduction's scripts alone: the tool runs beside us as the same user, so a signal that ends our process
#                      while it indexes counts against it (SPEC §8)
#   ORACLE_SHOW        top groups to print per candidate bucket (default 3)
#   ORACLE_REDACT=1    for code that must not leave this machine: the oracle prints only
#                      bucket counts, and a failure names its log instead of printing it
# Exit: 0 done (a subject that failed is scored as misses, SPEC §8); 3 the reference failed on this repository (its indexer, or
# the oracle on an empty graph too); 2 usage; 4 an index step (ORACLE_STEP) that ended
# before its tool was started, for usage too; 129, 130, 131 or 143 a signal stopped it while the tool indexed;
# anything else is no result about the repository, also 1 for a tool that was not started.
set -euo pipefail
# An entry of PATH or LD_LIBRARY_PATH that does not start at the root names the folder that a program stands in, below the repository's clone:
# none is used, as in lib/sandbox.ts. With builtins alone, before any program is looked up.
rooted() { local IFS=$2 e all=; set -f; for e in ${!1}; do case $e in /*) all=$all:$e;; esac; done; set +f; printf -v "$1" %s "${all#:}"; }
rooted PATH :; [ -n "$PATH" ] || PATH=/usr/bin:/bin
[ -z "${LD_LIBRARY_PATH+set}" ] || { rooted LD_LIBRARY_PATH ':;'; [ -n "$LD_LIBRARY_PATH" ] || unset LD_LIBRARY_PATH; }
# A tool runs as this script's user and could change any file that says how far the script came, but not its exit code.
not_begun() { local s=$?; [ $s = 0 ] || [ $s -gt 128 ] || exit 4; }
[ "${ORACLE_STEP:-}" != index ] || trap not_begun EXIT
[ $# -ge 3 ] || { sed -n '2,3p' "$0"; exit 2; }
# a git hook's variables (GIT_INDEX_FILE, GIT_DIR) name the hook's repository: the git here works on its own clone.
# Settings given through the environment (GIT_CONFIG_COUNT and the like) are the caller's own, and stay.
git_vars=$(git rev-parse --local-env-vars | grep -v '^GIT_CONFIG'); unset $git_vars
# git on the clone, once something else may have written its settings: no file monitor and no hook it
# names (SAFE_GIT, lib/sandbox.ts; oracle/git-config-test.ts holds the two together)
own_git() { git -c safe.bareRepository=explicit -c core.fsmonitor=false -c core.hooksPath=/dev/null "$@"; }
name=$1 src=$(cd "$2" && pwd) lang=$3; shift 3
ORACLE_CHECKOUT=$(cd "$src" && pwd -P); export ORACLE_CHECKOUT; unset ORACLE_NOT_OPENED # for oracle/sandboxed.ts and the oracle; never the caller's
qa=$(cd "$(dirname "$0")/.." && pwd)
cfg() { node "$qa/lib/config.ts" "$1"; }
subject=${CGQA_SUBJECT:-codegraph}
step=${ORACLE_STEP:-}
case $step in ''|index|score) ;; *) echo "$name: ORACLE_STEP must be index or score" >&2; exit 2;; esac
[ -z "$step" ] || [ "$subject" != none ] || { echo "$name: ORACLE_STEP needs a tool: CGQA_SUBJECT=none runs none" >&2; exit 2; }
modules=; [ "$subject" != none ] || modules=${CGQA_GO_MODULES:-}
if [ "$subject" = none ]; then build=; w=$(cfg work)/w-$name-reference
elif [ "$subject" = codegraph ]; then build=$(cfg codegraphBuild); w=$(cfg work)/w-$name
else build=${CGQA_BUILD:-$(node "$qa/lib/subjects/index.ts" "$subject" default-build)}; w=$(cfg work)/w-$name-$subject; fi
tools=$(cfg tools)
# absolute before the cd below: relative tools, build or scip program (from a variable or the settings file) are from the directory run.sh was started in
case $tools in /*) ;; *) tools=$PWD/$tools ;; esac
case $build in ''|/*) ;; *) build=$PWD/$build ;; esac
export ORACLE_TOOLS=$tools
SCIP_BIN=$(cfg scipBin); case $SCIP_BIN in /*) ;; */*) SCIP_BIN=$PWD/$SCIP_BIN ;; esac; export SCIP_BIN # a name alone is looked up on PATH
# The npm tools' tree, resolved once from this checkout's lock and exported: this run, and everything it starts
# (scip-python.sh, the oracle's TypeScript in oracle/ts-ast.ts), reads one tree from start to end (#173).
ORACLE_NPM_TREE=$(node "$qa/lib/npm-tree.ts" --lock); export ORACLE_NPM_TREE
npm_tools=$tools/$ORACLE_NPM_TREE
scip_cache=$(cfg scipCache)
# the index file $2 (from indexer $1), moved into the cache only if it is a plain file: a link the indexer
# (or a build it ran) left there would be followed on the host
take_scip() {
  { [ -f "$2" ] && [ ! -L "$2" ]; } || reference_failed "$1 wrote no SCIP index (or not a plain file):"
  mv "$2" "$scip.tmp"; mv "$scip.tmp" "$scip"
}
[ "$subject" = none ] || [ "$step" = score ] || [ -f "$build" ] || { echo "$name: no build at $build" >&2; exit 1; }
case $lang in ts|python|go|jvm|rust) ;; *) echo "$name: language must be ts, python, go, jvm or rust" >&2; exit 2;; esac
case $lang in ts|python) [ -d "$npm_tools" ] || { echo "$name: no oracle tools for this checkout's docker/package-lock.json at $npm_tools: run tools/setup-oracle-tools.sh" >&2; exit 1; };; esac
# How the tool and the indexer are isolated is asked once, before anything starts or is removed, and told to all that this run starts. Without a usable answer
# the tool does not run, and that is no result about it. For the indexer it matters only when the reference is not in the cache (below); tools/reference.ts asks before
# its time limit starts, and passes on the reason why there is no answer.
if [ "$subject" != none ] && [ "$step" != score ]; then
  GRAPH_ASSAY_ISOLATION=$(node "$qa/lib/subjects/index.ts" "$subject" isolation) || { echo "$name: $subject was not run" >&2; exit 1; }
  export GRAPH_ASSAY_ISOLATION; echo "$name: $subject isolation: $GRAPH_ASSAY_ISOLATION"
fi
# The steps that start no indexer ask too, because under bwrap the key of the cache holds what is not opened. Docker builds Java and Rust.
no_indexer='' by_rule='' dot_venv='' open_path=()
if [ "$step" != index ] && [ "$lang" != jvm ] && [ "$lang" != rust ]; then
  no_indexer=${ORACLE_NO_INDEX_ISOLATION:-}
  if [ -z "$no_indexer" ]; then
    asked=0; said=$(node "$qa/oracle/sandboxed.ts" --isolation) || asked=$?
    case $asked in 0) export GRAPH_ASSAY_INDEX_ISOLATION=$said;; 4) no_indexer=$said;; *) exit 1;; esac
  fi
  # Under bwrap a folder outside the checkout that an install or a link in it names is open to the indexer only when GRAPH_ASSAY_INDEX_RO names it (the rule is
  # in oracle/sandboxed.ts). First the PATH and the .venv, because the folders of its first node, python3 and pip3 are opened. The other kinds hide no folder.
  if [ -n "$no_indexer" ] || [ "$GRAPH_ASSAY_INDEX_ISOLATION" = bwrap ]; then
    by_rule=1; [ "$lang" != python ] || [ ! -d "$src/.venv" ] || dot_venv=$src/.venv
    while IFS= read -r -d '' x; do open_path+=("$x"); done < <(node "$qa/oracle/sandboxed.ts" --path ${dot_venv:+"$dot_venv"})
    [ ${#open_path[@]} -ge 3 ] || { echo "$name: nothing was run" >&2; exit 1; }
    export PATH=${open_path[0]}
  fi
  # fetching Go modules starts no indexer: without an answer it goes on, with the key that bwrap gives
  if [ "$lang" = go ] && [ "$modules" = fetch ]; then no_indexer=''; fi
fi
# an indexer runs sandboxed: its executable by its real path (that directory readable, wherever it is), its
# output in a fresh dir of its own, which must hold a plain file when it is done
node_bin=$(readlink -f "$(command -v node)")
sandboxed=(node "$qa/oracle/sandboxed.ts" --nice --memory "${ORACLE_INDEX_MEMORY:-16g}" --ro "$(dirname "$node_bin")"
  --ro "$tools" --ro "$w/repo" --rw "$w/scip-out")
export CODEGRAPH_KERNEL=${CODEGRAPH_KERNEL:-0} CODEGRAPH_NO_TELEMETRY=1 NODE_NO_WARNINGS=1
# the reference failed on this repository: say how, show the end of log $2, exit 3
reference_failed() { echo "$name: $1 FAILED"; [ -z "${2:-}" ] || logtail "$2"; exit 3; }
logtail() { if [ "${ORACLE_REDACT:-}" = 1 ]; then echo "  (log withheld: $1)"; elif [ -f "$1" ]; then tail -5 "$1" || true; else echo "  (no log: $1)"; fi; }

# a tool may have left a dir it made unreadable in its output dir: give the owner bits back first. Dirs only, and no link
# followed: a file there can be a hard link to one elsewhere (as lib/sandbox.ts remove())
unlock() { if [ -e "$w" ]; then PATH=/usr/bin:/bin find "$w" -type d ! -perm -700 -execdir chmod u+rwx -- {} \; 2>/dev/null || true; fi; }
unlock
if [ "$step" = score ]; then
  # what the index step left, and nothing else in that directory: plain files only, no link followed. An unfinished
  # index step is refused before anything is removed, so the results of a run in one go stay.
  plain() { [ -f "$w/$1" ] && [ ! -L "$w/$1" ]; }
  { [ ! -L "$w" ] && plain indexed-commit && plain snapshot.json; } \
    || { echo "$name: no finished index step in $w (ORACLE_STEP=index)" >&2; exit 1; }
  find "$w" -mindepth 1 -maxdepth 1 ! \( -type f \( -name indexed-commit -o -name snapshot.json -o -name subject-failed \
    -o -name index.time -o -name init.log -o -name snapshot.log \) \) -exec rm -rf -- {} +
else rm -rf "$w"; fi
mkdir -p "$w/home" "$scip_cache"
git clone -q --no-hardlinks "$src" "$w/repo"
sha=$(own_git -C "$w/repo" rev-parse HEAD)
if [ "$step" = score ] && [ "$(head -c 100 "$w/indexed-commit")" != "$sha" ]; then
  echo "$name: the graph in $w is not of this commit (${sha:0:12}): index again" >&2; exit 1
fi
# SPEC §11 (#169): every tool's private config files leave the clone before anything indexes it (all subjects
# alike; HEAD unchanged); the removed paths go to masked.txt (a JSON string per line), which tools/repro.ts records in the manifest
node "$qa/oracle/mask.ts" "$w/repo" > "$w/masked.txt"
echo "$name: masked $(wc -l < "$w/masked.txt" | tr -d ' ') tool config file(s)"
cd "$w/repo"
# A .venv that the commit holds and the working tree lacks (a link that leads nowhere there, too) was read from the clone once. Under bwrap it is not:
# another index, so another key. Looked at here, before a tool can make one.
no_clone_venv=; [ -z "$by_rule" ] || [ "$lang" != python ] || [ -n "$dot_venv" ] || [ ! -d .venv ] || no_clone_venv=clone-venv-not-read
# scip-typescript needs the dependencies' types; borrow the source checkout's node_modules (the sandbox reads
# the whole checkout, so a workspace link in node_modules to ../packages/x still resolves).
for d in . "$@"; do
  if [ -d "$src/$d/node_modules" ] && [ ! -e "$d/node_modules" ]; then ln -s "$src/$d/node_modules" "$d/node_modules"; fi
done

# A process of ours that a signal ended while the subject ran ($1: its exit code): that came from outside, so there is no result and oracle/run-all.sh stops
# (SPEC §8). Except in the reproduction (GRAPH_ASSAY_ONE_CONTAINER, which its scripts set): there the subject runs beside us as the same user and could send it.
stopped() {
  [ "${GRAPH_ASSAY_ONE_CONTAINER:-}" != 1 ] || return 0
  echo "$name: stopped from outside (exit $1) while $subject was indexing: no result" >&2; exit "$1"
}
# index.time: wall seconds and peak RSS (KB) of the subject's index, for the resource columns (SPEC §7), and for some tools a third number (below)
# GNU time only (BSD time, as on macOS, rejects -f, which would fail every index).
timer=(); /usr/bin/time -f '' true 2>/dev/null && timer=(/usr/bin/time -f '%e %M' -o "$w/index.time")
# SPEC §8: a subject that times out, crashes, exits non-zero or writes an invalid snapshot fails this
# repository. That is a result, not a harness error: the oracle still runs, against an empty snapshot,
# so every SCIP call site is a miss with the oracle's own denominator, and both outputs record
# `subjectFailed`. An oracle (SCIP) failure stops the run, and so does a tool that was not started or that was stopped from outside (below). A graph the oracle fails on is a failure of the
# subject too, when it finishes on the empty one (below).
failed=""
if [ "$step" = score ]; then
  # Only a reason that the index step writes counts (below): a tool could have put any text there, and it goes into tables.
  # The empty graph a failed tool gets below is a new file: a hard link in its place is not written through.
  if [ -e "$w/subject-failed" ]; then
    rm -f "$w/snapshot.json"; failed=$(head -c 100 "$w/subject-failed" | tr -d '\000')
    # the rest are the host's own, for a tool whose container gave no graph (lib/part.ts, tools/repro-host.ts)
    ours='^(index exited [0-9]{1,3}|snapshot failed|exit [0-9]{1,3}|out of time|out of memory|wrote more than its limit|did not finish its index step|named another commit than the one it was given|failed, and gave no reason that can be used|left no snapshot\.json|left a link as snapshot\.json|left a snapshot\.json (that is no file|that cannot be read \([A-Z]+\)|of [0-9]+ bytes, over the limit of [0-9]+))$'
    [[ $failed =~ $ours ]] || failed="failed, and gave no reason that can be used"
  fi
elif [ "$subject" != none ]; then
  # graph-assay reads these tools' stores in a process of its own. Where that cannot start, the tool has not failed: tried before it runs (SPEC §8)
  own_reader=; entry=("$qa/lib/subjects/index.ts" "$subject" index . "$build")
  case $subject in codebase-memory-mcp|code-review-graph)
    own_reader=1; entry=("$qa/lib/subjects/$subject.ts" index . "$build" "$w/reader.time")
    node "$qa/lib/subjects/$subject.ts" check-reader >&2 || { echo "$name: graph-assay cannot read a store of $subject here, so it was not run" >&2; exit 1; };;
  esac
  export GRAPH_ASSAY_INDEX_EXIT=$w/index.exit
  CGQA_NICE=1 ${timer[@]+"${timer[@]}"} node "${entry[@]}" > "$w/init.log" 2>&1 || {
    s=$?
    # a failure counts against the subject only where its adapter says that it was started (indexCommand in lib/sandbox.ts)
    case $s in
      100) own=; [ -L "$w/index.exit" ] || [ ! -f "$w/index.exit" ] || own=$(head -c 4 "$w/index.exit" | tr -d '\0') || true
        # the whole file is that number and the end of its line, or the code is not known
        { [[ $own =~ ^[0-9]{1,3}$ ]] && printf '%s\n' "$own" | cmp -s - "$w/index.exit"; } || own=1; failed="index exited $own";;
      129|130|131|143) stopped "$s"; failed="index exited $s";;
      12[89]|1[3-9]?|2??) failed="index exited $s";; # the adapter was killed, crashed or had no memory left: the subject can cause that
      *) logtail "$w/init.log"; echo "$name: $subject was not started: no result" >&2; exit 1;; # the index step: 4 (not_begun)
    esac
  }
  trap - EXIT # what ended the index step up to here is no failure of the tool (lib/part.ts)
  unlock # a directory that the tool left locked where something is removed below
  # A third number on the last line of index.time: the seconds of graph-assay's own process that read the tool's store (the adapter
  # writes them). bench/tables.ts takes them off. A new file, never through a link that the tool left there. A time that cannot be read, as after
  # a chmod by the tool, is left out: the tool is scored all the same. For another tool, a reader.time is one that the tool wrote.
  if [ -n "$own_reader" ] && [ -f "$w/index.time" ] && [ ! -L "$w/index.time" ] && [ -f "$w/reader.time" ] && [ ! -L "$w/reader.time" ]; then
    took=$(tail -c 200 "$w/index.time" | tr -d '\0') || took=
    rm -f "$w/index.time"
    [ -z "$took" ] || printf '%s %s\n' "$took" "$(head -c 20 "$w/reader.time" | tr -cd '0-9.')" > "$w/index.time"
  fi
  rm -rf "$w/reader.time"
  # what is written below is a new file, never through a link the tool left there
  if [ "$step" = index ]; then rm -rf "$w/snapshot.json" "$w/snapshot.log" "$w/subject-failed" "$w/indexed-commit"; fi
fi
# The oracle exports codegraph's store itself; any other subject, and codegraph when it is scored elsewhere, hands it a
# snapshot (writeSnapshot refuses an invalid one).
if [ -z "$failed" ] && [ "$step" != score ] && [ "$subject" != none ] && [ "$subject$step" != codegraph ]; then
  take=("$qa/lib/subjects/index.ts" "$subject" snapshot)
  # what the process of these two adapters copied out of the tool's store is read within the same limits (SPEC §8)
  case $subject in codebase-memory-mcp|code-review-graph) take=("$qa/lib/subjects/$subject.ts" limited-snapshot);; esac
  node "${take[@]}" . "$w/snapshot.json" "$build" > "$w/snapshot.log" 2>&1 || {
    s=$?; case $s in 129|130|131|143) stopped "$s";; esac; failed="snapshot failed"
  }
fi
if [ -n "$failed" ]; then
  echo "$name: $subject FAILED ($failed); scored as misses (SPEC §8)"; [ "$step" = score ] || logtail "$w/init.log"
  export ORACLE_SUBJECT_FAILED=$failed
fi
# an empty graph as file $1, for a tool that failed (every call is then a miss) and for no tool
empty_graph() {
  rm -rf "$1"
  node --input-type=module -e "import { writeSnapshot, SNAPSHOT_SCHEMA } from '$qa/lib/snapshot.ts';
    writeSnapshot(process.argv[1], { schema: SNAPSHOT_SCHEMA, subject: { name: process.argv[2] },
      capabilities: { siteLines: true, siteColumns: false, unresolved: true, provenance: true }, files: [], nodes: [], edges: [], unresolved: [] });" \
    "$1" "$subject"
}
if [ -n "$failed" ] || [ "$subject" = none ]; then empty_graph "$w/snapshot.json"; fi
if [ -n "$failed" ] || [ "$subject$step" != codegraph ]; then export ORACLE_SNAPSHOT=$w/snapshot.json; fi
if [ "$step" = index ]; then
  [ -z "$failed" ] || printf '%s\n' "$failed" > "$w/subject-failed"
  # last: without it the score step takes the directory for unfinished
  printf '%s\n' "$sha" > "$w/indexed-commit"
  echo "$name: indexed with $subject (${sha:0:12}), not scored; graph in $w/snapshot.json"; exit 0
fi

sha256() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }
case $lang in
  ts) tool_ver=$(node -p "require('$npm_tools/node_modules/@sourcegraph/scip-typescript/package.json').version");;
  python) tool_ver=$(node -p "require('$npm_tools/node_modules/@sourcegraph/scip-python/package.json').version");;
  go) tool_ver=$("$tools/scip-go" --version 2>&1 | head -1);;
  jvm) tool_ver=$(grep -o 'scip-java:[0-9.]*' "$qa/oracle/scip-java.sh");;
  # with all that decides what is in the index: the image, the script, and the check that refuses a broken build
  rust) tool_ver=$(sed -n 's/^FROM .*\(rust:[0-9.]*\)@.*/\1/p' "$qa/docker/scip-rust.Dockerfile")-$(cat "$qa/docker/scip-rust.Dockerfile" "$qa/oracle/scip-rust.sh" "$qa/oracle/rust-load.ts" | sha256 | cut -c1-12);;
esac
# SPEC §7: the oracle covers every tracked TS/JS file, not only those a tsconfig includes. A repo with
# a root tsconfig.json is indexed through oracle/ts-cover.ts's project (at the repo root, untracked,
# extending that tsconfig, listing every tracked TS/JS file; removed after indexing). Project dirs given
# on the command line are indexed as given.
projects=("$@"); cover=; inferred=()
if [ "$lang" = ts ] && [ $# -eq 0 ] && [ -f tsconfig.json ]; then
  cover=tracked-files-2
  projects=("$(node "$qa/oracle/ts-cover.ts" . 2> "$w/ts-cover.log")") \
    || { echo "$name: writing the covering tsconfig FAILED"; logtail "$w/ts-cover.log"; exit 1; }
fi
# A directory project with no tsconfig / jsconfig (e.g. express) is indexed through a tsconfig.json written
# below (oracle/ts-infer.ts); infer_tag is part of the SCIP cache key, so an index made before it (when
# scip-typescript's own inference gave `{}` next to a .ts file) is never reused. A project argument that is
# not a directory (a tsconfig file) is passed through as given.
infer_tag=
if [ "$lang" = ts ]; then
  for d in "${@:-.}"; do
    [ -d "$d" ] || continue
    [ -f "$d/tsconfig.json" ] || [ -f "$d/jsconfig.json" ] || infer_tag="inferred-allowjs-1"
  done
fi
# A Python repo is indexed against the source checkout's .venv, when it has one (#4): the clone never
# holds it, so third-party imports would not resolve. What it holds is part of the cache key: the
# interpreter version, the names in site-packages (with each distribution's version) and the path files.
# A path file naming a directory adds that directory's Python sources by content (they can change while
# every name stays the same): an editable sibling outside the checkout, or an untracked directory inside
# it (pip puts VCS editables in .venv/src; a directory only staged, not committed). One the cloned commit
# holds is indexed from the copy (scip-python.sh), so the commit already keys it, except for the files in it the
# commit lacks (a generated `_version.py`, a submodule's sources), which pyright reads from the checkout. Virtualenvs, .git and caches under it are skipped. Whatever cannot be
# read is named in the key and in a warning, never a silent exit.
venv='' venv_state=''
sha_cmd=(sha256sum); command -v sha256sum >/dev/null || sha_cmd=(shasum -a 256)
venv_warn() { echo "unreadable $1"; echo "oracle/run.sh: warning: cannot read $1 (noted in the SCIP cache key)" >&2; }
venv_sources() {
  (cd "$1" && find . \( -name .venv -o -name venv -o -name .git -o -name node_modules -o -name __pycache__ -o -name site-packages \) -prune \
      -o -type f \( -name '*.py' -o -name '*.pyi' \) -print0 2>/dev/null | LC_ALL=C sort -z | xargs -0 -r "${sha_cmd[@]}") || venv_warn "$1"
}
# The Python files under directory $1 that the indexed commit lacks ($2: the directory's path in the clone),
# by content: pyright reads them from the checkout through the path file, since the copy has none (Y5).
venv_untracked() {
  # names keep their `./`, so `-lead.py` is never an option; xargs fails if any file cannot be read (B3)
  # the commit's files under $2, listed from the commit (ls-tree HEAD), not the clone: a file oracle/mask.ts removed is
  # the commit's, not one it lacks, even where masking emptied the directory (#169). The whole commit, filtered by the
  # prefix: a submodule's gitlink at $2 has no files under it, so all its files count as ones the commit lacks.
  own_git -C "$w/repo" -c core.quotePath=false ls-tree -r --name-only HEAD 2>/dev/null \
    | awk -v p="${2:+$2/}" 'p == "" || index($0, p) == 1 { print "./" substr($0, length(p) + 1) }' > "$w/venv-tracked.txt" \
    || { venv_warn "$1"; return 0; } # pipefail: a git failure fails the pipeline
  (cd "$1" && find . \( -name .venv -o -name venv -o -name .git -o -name node_modules -o -name __pycache__ -o -name site-packages \
      -o -name .tox -o -name .nox \) -prune -o -type f \( -name '*.py' -o -name '*.pyi' \) -print 2>/dev/null | LC_ALL=C sort \
    | awk 'FILENAME == ARGV[1] { t[$0] = 1; next } !($0 in t)' "$w/venv-tracked.txt" - \
    | tr '\n' '\0' | xargs -0 -r "${sha_cmd[@]}") || venv_warn "$1"
}
venv_listing() {
  grep -i '^version' "$venv/pyvenv.cfg" 2>/dev/null || true
  local d f p q root rel
  root=$(cd "$src" && pwd -P)
  for d in "$venv"/lib*/python*/site-packages; do
    [ -d "$d" ] || continue
    basename "$(dirname "$d")"
    (cd "$d" && LC_ALL=C ls -1A | LC_ALL=C sort) || venv_warn "$d"
    for f in "$d"/*.pth; do
      [ -f "$f" ] || continue
      if ! cat "$f" 2>/dev/null; then venv_warn "$f"; continue; fi
      while IFS= read -r p || [ -n "$p" ]; do
        case $p in ''|'#'*|import*) continue ;; esac
        case $p in /*) ;; *) p=$d/$p ;; esac
        [ -d "$p" ] || continue
        q=$p
        if ! p=$(cd "$q" 2>/dev/null && pwd -P); then venv_warn "$q"; continue; fi
        # tracked means in the indexed clone ($w/repo, the commit), not merely staged in the checkout
        case "$p/" in "$root/"*)
          rel=${p#"$root"}; rel=${rel#/}
          # scip-python.sh does not remap a path holding `"` or `\`: pyright reads all of it from the checkout (B5)
          case $rel in *'"'*|*'\'*) ;; *)
            if [ -n "$(own_git -C "$w/repo" ls-tree -r --name-only HEAD -- "${rel:-.}" 2>/dev/null | head -1)" ]; then
              echo "path-file directory $p (files the commit lacks)"; venv_untracked "$p" "$rel"; continue
            fi ;;
          esac ;;
        esac
        echo "path-file directory $p"
        venv_sources "$p"
      done < "$f"
    done
  done
  return 0
}
# under bwrap only one that was there, and open, when the rule was asked: a link that led nowhere then can lead somewhere since the clone is there
if [ "$lang" = python ] && [ -d "$src/.venv" ] && { [ -z "$by_rule" ] || [ "${open_path[1]}" = open ]; }; then
  venv=$src/.venv
  venv_state=venv-$(venv_listing | sha256 | cut -c1-16)
fi
# Under bwrap, what this checkout's install leads to outside it: all of it goes to oracle/sandboxed.ts, which says which folders are not opened and how to open them
# (also when the index is in the cache), writes their names down for the results, and gives a tag for the key when there is any. Names and paths, each ended
# by a NUL: the entries taken out of PATH, the .venv, what its path files name (read as oracle/scip-python.sh reads them), the links of npm.
links=()
if [ -n "$by_rule" ] && [ "$lang" = ts ]; then
  # node_modules entries linked from outside the checkout (`file:../shared`, npm link) are read at their targets, sandboxed.ts remaking each link on the way
  while IFS= read -r -d '' l; do
    t=$(readlink -f "$l") || continue
    case "$t/" in "$ORACLE_CHECKOUT/"*) continue ;; esac
    links+=(--ro-extra "$l")
  done < <(find "$ORACLE_CHECKOUT" -path '*/node_modules/*' -prune -o -name node_modules -type d -print0 2>/dev/null \
    | xargs -0 -r -I{} find {} -mindepth 1 -maxdepth 2 -type l -print0 2>/dev/null)
fi
led_outside() {
  local f p l
  [ ${#open_path[@]} -le 3 ] || printf '%s\0' "${open_path[@]:3}"
  [ -z "$dot_venv" ] || printf '%s\0' .venv "$dot_venv"
  if [ -n "$venv" ]; then
    for f in "$venv"/lib*/python*/site-packages/*.pth; do
      [ -f "$f" ] || continue
      while IFS= read -r p || [ -n "$p" ]; do
        case $p in ''|'#'*|import*) continue ;; esac
        case $p in /*) ;; *) p=$(dirname "$f")/$p ;; esac
        [ ! -d "$p" ] || printf '%s\0' "${f#"$src"/}" "$p"
      done < "$f" 2>/dev/null || true
    done
  fi
  for l in ${links[@]+"${links[@]}"}; do [ "$l" = --ro-extra ] || printf '%s\0' "${l#"$ORACLE_CHECKOUT"/}" "$l"; done
}
outside_tag=
if [ -n "$by_rule" ]; then
  rm -rf "$w/not-opened.json" # a tool could have put a link there
  outside_tag=$(led_outside | node "$qa/oracle/sandboxed.ts" --outside "$w/not-opened.json" "$name") || exit 1
  [ ! -f "$w/not-opened.json" ] || export ORACLE_NOT_OPENED=$w/not-opened.json
  # the key depends on a question that had no answer
  if [ -n "$no_indexer" ] && [ -n "${open_path[2]}$outside_tag$no_clone_venv" ]; then echo "$name: no reference: $no_indexer" >&2; exit 1; fi
fi
# a clone oracle/mask.ts removed files from is another tree than its commit: never reuse an index of the commit as it was (#169)
mask_tag=; [ -s "$w/masked.txt" ] && mask_tag=masked-$(sha256 < "$w/masked.txt" | cut -c1-16)
# the build tool scip-java is told to use (ORACLE_JVM_BUILD_TOOL, or maven for a repo with both builds); none: no tag
# and the Maven arguments it adds (Apache Commons POMs); none: no tag, so such a repo keeps its key. A bad name stops here.
jvm_tag=; jvm_args_tag=
if [ "$lang" = jvm ]; then
  jvm_tool=$(bash "$qa/oracle/scip-java.sh" --build-tool-of "$w/repo") || exit 2
  jvm_args=$(bash "$qa/oracle/scip-java.sh" --maven-args-of "$w/repo") || exit 2
  [ -n "$jvm_tool" ] && jvm_tag=build-tool-$jvm_tool
  [ -n "$jvm_args" ] && jvm_args_tag=maven-args-$(printf '%s' "$jvm_args" | sha256 | cut -c1-12)
fi
# TS and Python index with the npm tree's indexer: a cached index from another tree is not this run's (#173)
npm_tag=; case $lang in ts|python) npm_tag=$ORACLE_NPM_TREE;; esac
key=$(printf '%s\n' "$name" "$sha" "$lang" "$*" "$tool_ver" ${open_path[2]:-} $outside_tag $no_clone_venv "$(sha256 "$qa/oracle/scip-python.sh" | cut -c1-12)" $jvm_tag $jvm_args_tag $cover $infer_tag $venv_state $mask_tag $npm_tag | sha256 | cut -c1-16)
scip=$scip_cache/$name-${sha:0:12}-$key.scip
if [ -s "$scip" ]; then
  echo "$name: SCIP cache hit (${sha:0:12}, $lang $tool_ver)"
  [ "$modules" != fetch ] || exit 0
elif [ "$step" = score ]; then
  echo "$name: the reference's index is not in $scip_cache (${sha:0:12}, $lang $tool_ver): run it first (CGQA_SUBJECT=none)" >&2; exit 1
elif [ -n "$no_indexer" ]; then echo "$name: no reference: $no_indexer" >&2; exit 1
elif [ "$lang" = ts ]; then
  # A project with no tsconfig / jsconfig (e.g. express) gets the tsconfig.json scip-typescript's
  # --infer-tsconfig would write, except that oracle/ts-infer.ts always allows JS: the inferred one is `{}` as
  # soon as the directory holds a .ts file (an index.d.ts), which indexes no .js at all (#149). Written on the
  # host, untracked and never over a path that exists, and removed after indexing; scip-typescript then writes
  # nothing into the copy.
  if [ -n "$infer_tag" ]; then
    for d in "${@:-.}"; do
      { [ -d "$d" ] && [ ! -f "$d/tsconfig.json" ]; } || continue
      p=$(node "$qa/oracle/ts-infer.ts" "$d" "$w/repo") || { echo "$name: writing the inferred tsconfig FAILED"; exit 1; }
      inferred+=("$p")
    done
  fi
  mkdir -p "$w/scip-out"
  "${sandboxed[@]}" --ro "$src" ${links[@]+"${links[@]}"} -- \
    "$node_bin" --max-old-space-size=6000 "$npm_tools/node_modules/.bin/scip-typescript" index ${projects[@]+"${projects[@]}"} --output "$w/scip-out/index.scip" > "$w/scip.log" 2>&1 \
    || reference_failed scip-typescript "$w/scip.log"
  take_scip scip-typescript "$w/scip-out/index.scip"
elif [ "$lang" = go ]; then
  # The modules come first, on the host and with the network, into graph-assay's own module cache (no
  # repository code runs): scip-go then reads them offline. The toolchain is the one go.mod asks for, as
  # unisolated (fetched into that cache if newer than the host's). A vendored repo needs no download; one
  # that fails (a private or removed module) leaves scip-go to load what it can, as before. A go file the
  # repository tracks as a link is never read or written through: no download, the host's toolchain.
  # Whatever go files the download wrote are put back as committed.
  gomod=$(cfg goModCache); mkdir -p "$gomod" "$w/scip-out"
  gofiles=(':(glob)**/go.mod' ':(glob)**/go.sum' ':(glob)**/go.work' ':(glob)**/go.work.sum')
  # awk reads all of git's output (exiting early would SIGPIPE git and fail the pipeline under pipefail)
  linked=$(own_git ls-files -s -- "${gofiles[@]}" | awk '$1 == "120000" && !s { s = $0 } END { print s }')
  # a go.work `use` or a local `replace` outside the copy would be read (and its modules fetched) on the
  # host too; read as text (oracle/go-outside.ts), no go command run, and only when no go file is a link
  outside=; [ -n "$linked" ] || outside=$(node "$qa/oracle/go-outside.ts" .) || { echo "$name: checking go.work and replace paths FAILED"; exit 1; }
  # only the repository's own go.work (none in a parent dir, none from the environment), on the host and inside
  # (empty: go finds the repository's go.work itself, from its real or logical cwd alike)
  if [ -f go.work ]; then gowork=; else gowork=off; fi
  if [ -n "$linked" ] || [ -n "$outside" ]; then
    if [ -n "$linked" ]; then why="a go file is a link (${linked##*$'\t'})"; else why="go.work or a replace names a directory outside the repository, or has a line not read plainly ($outside)"; fi
    echo "$name: $why; modules not downloaded, the host's toolchain"
    : > "$w/modules-not-asked-for"
    goroot=$(GOWORK=$gowork GOTOOLCHAIN=local GOFLAGS='' go env GOROOT) || reference_failed "go env GOROOT (is go on PATH?)"
  else
    [ "$modules" != cached ] || export GOPROXY=off
    goroot=$(GOWORK=$gowork GOMODCACHE=$gomod GOFLAGS='' go env GOROOT 2> "$w/gomod.log") \
      || reference_failed "go env GOROOT (is go on PATH? the toolchain go.mod asks for?)" "$w/gomod.log"
    if [ ! -f vendor/modules.txt ] && [ "$modules" != cached ]; then
      GOWORK=$gowork GOMODCACHE=$gomod GOFLAGS='' go mod download >> "$w/gomod.log" 2>&1 \
        || { [ "$modules" != fetch ] || reference_failed "go mod download" "$w/gomod.log"
             echo "$name: go mod download failed; scip-go loads what it can (see $w/gomod.log)"; }
    fi
  fi
  [ "$modules" != fetch ] || exit 0
  # diff and checkout run the filters a .git names, and the tool had this checkout's: they get a .git no tool has seen
  rm -rf "$w/go-git"; git clone -q --no-hardlinks --no-checkout "$src" "$w/go-git"
  go_git() { own_git --git-dir="$w/go-git/.git" --work-tree="$w/repo" "$@"; }
  go_git read-tree "$sha"
  node "$qa/oracle/mask.ts" "$w/go-git" > /dev/null # what was taken out of the checkout stays out
  while IFS= read -r -d '' f; do go_git checkout -q -- "$f"; done < <(go_git diff --name-only -z -- "${gofiles[@]}")
  while IFS= read -r -d '' f; do rm -f -- "$f"; done < <(go_git ls-files -o -z -- "${gofiles[@]}")
  rm -rf "$w/go-git"
  "${sandboxed[@]}" --ro "$goroot" --ro "$gomod" \
    --env "PATH=$goroot/bin:$PATH" --env "GOMODCACHE=$gomod" \
    --env GOPROXY=off --env GOSUMDB=off --env GOTOOLCHAIN=local --env GOFLAGS= --env "GOWORK=$gowork" -- \
    "$tools/scip-go" --output "$w/scip-out/index.scip" > "$w/scip.log" 2>&1 \
    || reference_failed scip-go "$w/scip.log"
  take_scip scip-go "$w/scip-out/index.scip"
elif [ "$lang" = jvm ]; then
  # scip-java writes <repo>/index.scip; index a throwaway copy so the build's output stays out of $w/repo.
  # an index.scip the repo tracks would pass for one this build wrote
  rm -rf "$w/jvm-build"; cp -a "$w/repo" "$w/jvm-build"; rm -rf "$w/jvm-build/.codegraph" "$w/jvm-build/index.scip"
  bash "$qa/oracle/scip-java.sh" "$w/jvm-build" > "$w/scip.log" 2>&1 \
    || reference_failed scip-java "$w/scip.log"
  take_scip scip-java "$w/jvm-build/index.scip"; rm -rf "$w/jvm-build"
elif [ "$lang" = rust ]; then
  # The script builds a copy in its container, and gives no index rather than a wrong one. It gets a clone that no tool has seen: a
  # tool's store would take its memory, and a file that the tool left could change the build or stop it.
  mkdir -p "$w/scip-out"; rm -rf "$w/rust-src"
  git clone -q --no-hardlinks --no-checkout "$src" "$w/rust-src"; own_git -C "$w/rust-src" checkout -q --detach "$sha"
  node "$qa/oracle/mask.ts" "$w/rust-src" > /dev/null
  bash "$qa/oracle/scip-rust.sh" "$w/rust-src" "$w/scip-out/index.scip" > "$w/scip.log" 2>&1 \
    || reference_failed rust-analyzer "$w/scip.log"
  rm -rf "$w/rust-src"
  take_scip rust-analyzer "$w/scip-out/index.scip"
else
  [ -z "$by_rule" ] || [ -n "$venv" ] || venv=/nonexistent/.venv # named, so that the script does not take one from the clone
  bash "$qa/oracle/scip-python.sh" "$w/repo" "$scip.tmp" ${venv:+"$venv"} > "$w/scip.log" 2>&1 \
    || { rm -f "$scip.tmp"; reference_failed scip-python "$w/scip.log"; }
  mv "$scip.tmp" "$scip"
fi
# how the indexer was isolated, on the terminal as well as in its log (SECURITY.md)
if [ -f "$w/scip.log" ] && l=$(grep -m1 '^\[graph-assay\] indexer isolation' "$w/scip.log"); then echo "$name:${l#\[graph-assay\]}"; fi
# The covering project is untracked scaffolding: take it out of the checkout before scoring.
[ -z "$cover" ] || rm -f "${projects[0]}"
[ ${#inferred[@]} -eq 0 ] || rm -f "${inferred[@]}"

case $lang in python|go|jvm|rust) export ORACLE_LANG=$lang;; esac
# One half of the scoring: what it is called, its log (none: the terminal), then the oracle's arguments. A killed one says nothing
# about the graph or the reference, so the run stops there. (134 and 139 are no kill: node ends itself so, 134 when its heap is full.)
score_with=(node); [ -z "${ORACLE_SCORE_HEAP:-}" ] || score_with+=("--max-old-space-size=$ORACLE_SCORE_HEAP")
[ -z "${ORACLE_SCORE_SECONDS:-}" ] || score_with=(timeout "$ORACLE_SCORE_SECONDS" "${score_with[@]}")
oracle() {
  local what=$1 log=$2 status=0; shift 2
  if [ -n "$log" ]; then "${score_with[@]}" "$qa/oracle/oracle.ts" "$@" > "$log" || status=$?; else "${score_with[@]}" "$qa/oracle/oracle.ts" "$@" || status=$?; fi
  case $status in 0) return 0;; 129|130|131|137|141|142|143) echo "$name: $what was killed (exit $status): no result" >&2; exit 1;; esac
  unscored=$what unscored_log=$log unscored_status=$status; return 1
}
# The second is the inverse check, quietly: its buckets go to out-missing.json (and into baselines).
score() {
  rm -rf "$w/out.json" "$w/out-missing.json"; export ORACLE_ALLSITES=1
  ORACLE_SHOW=${ORACLE_SHOW:-3} oracle "the oracle" "" "$w/repo" "$scip" "$w/out.json" \
    && ORACLE_MODE=missing ORACLE_SHOW=0 oracle "the oracle's inverse check" "$w/missing.txt" "$w/repo" "$scip" "$w/out-missing.json"
}
if ! score; then
  # SPEC §8: whose failure it is, an empty graph with the same reference tells
  if [ "$subject" = none ] || [ -n "$failed" ]; then reference_failed "$unscored" "$unscored_log"; fi
  # The tool's graph and the log of this pass stay, so scoring again gives the same.
  failed="$unscored exited $unscored_status on its graph"; rm -rf "$w/missing-failed.txt"; [ -z "$unscored_log" ] || mv "$unscored_log" "$w/missing-failed.txt"
  export ORACLE_SUBJECT_FAILED=$failed ORACLE_SNAPSHOT=$w/empty-graph.json; empty_graph "$w/empty-graph.json"
  score || reference_failed "$unscored" "$unscored_log"
  echo "$name: $subject FAILED ($failed); scored as misses (SPEC §8)"
fi
echo "$name: full results in $w/out.json, missing-edge buckets in $w/out-missing.json"
