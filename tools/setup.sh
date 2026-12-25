#!/usr/bin/env bash
# One-command setup: the oracle's SCIP tools and a build of each subject, where lib/config.ts looks.
# Usage: tools/setup.sh [--codegraph <commit>] [--no-codegraph] [--no-cgr] [--no-cbm] [--no-crg] [--no-scip] [--no-sandbox] [--cgc] [--unlocked] [--dry-run]
#   --codegraph  codegraph commit to build (default: the Docker reproduction's pin)
#   --no-*       skip that part; --dry-run prints the steps and changes nothing
#   --unlocked   allow code-graph-rag without the hash lock (any Python but 3.12 on x86_64): its
#                dependencies then float, so scores may differ from the reproduction's
#   --cgc        also install CodeGraphContext (outside the canonical set, #373): Python 3.12 on Linux x86_64, and zstd
# Needs node 22.18+ (23.6+ on the 23 line), below 25, and git; python3 (3.12 for the hash-locked code-graph-rag install); go for scip-go.
# The venvs use /usr/bin/python3.12 where it exists (the docker sandbox's Python, lib/sandbox.ts), else
# python3. --no-sandbox skips building the sandbox image (needs docker; Linux only).
set -euo pipefail
qa=$(cd "$(dirname "$0")/.." && pwd)
# The reproduction's pins (codegraph commit, code-graph-rag and codebase-memory-mcp versions and checksum)
# The reproduction's pins, read one by one: nothing in pins.env is sourced (#10)
pin() { "$qa/tools/pins-args" --get "$1"; }
cg=$(pin CODEGRAPH_COMMIT)
cgr_version=$(pin CGR_VERSION)
cbm_version=$(pin CBM_VERSION)
cbm_sha256=$(pin CBM_SHA256)
do_cg=1 do_cgr=1 do_cbm=1 do_crg=1 do_scip=1 do_sandbox=1 do_cgc=0 dry=0 unlocked=0
tmp='' cgc_tmp=''   # removed on exit, so never taken from the caller's environment
py=python3; [ -x /usr/bin/python3.12 ] && py=/usr/bin/python3.12
py=${GRAPH_ASSAY_SETUP_PYTHON:-$py}   # the tests use a stand-in
while [ $# -gt 0 ]; do
  case $1 in
    --codegraph) [ $# -ge 2 ] || { sed -n '3,8p' "$0"; exit 2; }; cg=$2; shift 2;;
    --no-codegraph) do_cg=0; shift;;
    --no-cgr) do_cgr=0; shift;;
    --no-cbm) do_cbm=0; shift;;
    --no-crg) do_crg=0; shift;;
    --no-scip) do_scip=0; shift;;
    --no-sandbox) do_sandbox=0; shift;;
    --cgc) do_cgc=1; shift;;
    --dry-run) dry=1; shift;;
    --unlocked) unlocked=1; shift;;
    *) sed -n '3,8p' "$0"; exit 2;;
  esac
done
# the sha256 of stdin, and its first 12 hex: a venv's identity
sha256() { if command -v sha256sum >/dev/null; then sha256sum; else shasum -a 256; fi | cut -c1-64; }
hash12() { sha256 | cut -c1-12; }
subjects=$(node "$qa/lib/config.ts" subjects)
step() { echo "setup: $*"; }
run() { if [ "$dry" = 1 ]; then echo "  would run: $*"; else "$@"; fi; }

# Every platform gate runs before the first install, so an unsupported part fails fast instead of
# after the other parts have installed.
locked=0
if [ "$do_cgr" = 1 ]; then
  [ "$("$py" -c 'import sys; print(f"{sys.version_info[0]}.{sys.version_info[1]}")')" = 3.12 ] && [ "$(uname -m)" = x86_64 ] && locked=1
  if [ "$locked" != 1 ] && [ "$unlocked" != 1 ]; then
    echo "setup: the hash-locked code-graph-rag install needs Python 3.12 on x86_64; pass --unlocked to install $cgr_version with floating dependencies, or --no-cgr" >&2
    exit 1
  fi
fi
if [ "$do_cbm" = 1 ] && [ "$(uname -s)-$(uname -m)" != Linux-x86_64 ]; then
  echo "setup: codebase-memory-mcp is pinned for linux-amd64 only; pass --no-cbm on $(uname -s)-$(uname -m)" >&2
  exit 1
fi
# code-review-graph's lock was resolved for Python 3.11+ (3.10 also needs tomli, which it does not
# list) and holds no Windows-only dependencies.
if [ "$do_crg" = 1 ]; then
  if ! "$py" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)' || ! case $(uname -s) in Linux|Darwin) true;; *) false;; esac; then
    echo "setup: the hash-locked code-review-graph install needs Python 3.11+ on Linux or macOS; pass --no-crg" >&2
    exit 1
  fi
fi
if [ "$do_cgc" = 1 ]; then
  if [ "$("$py" -c 'import sys; print(f"{sys.version_info[0]}.{sys.version_info[1]}")')" != 3.12 ] || [ "$(uname -s)-$(uname -m)" != Linux-x86_64 ]; then
    echo "setup: the hash-locked CodeGraphContext install needs Python 3.12 on Linux x86_64; leave out --cgc" >&2
    exit 1
  fi
  command -v zstd >/dev/null || { echo "setup: --cgc needs the zstd program to unpack CodeGraphContext's parsers" >&2; exit 1; }
fi

if [ "$do_scip" = 1 ]; then
  step "SCIP tools -> $(node "$qa/lib/config.ts" tools)"
  run "$qa/tools/setup-oracle-tools.sh"
fi
if [ "$do_cg" = 1 ]; then
  step "codegraph $cg -> $subjects/codegraph"
  run "$qa/tools/build-codegraph.sh" "$cg" "$subjects/codegraph"
fi
if [ "$do_cgr" = 1 ]; then
  # The same scheme as code-review-graph below: each lock (and interpreter) gets its own fresh
  # venv-<hash>, and `venv` links to it only after pip succeeds, so a lock that drops a package never
  # inherits it from an older install and a failed install keeps the working one (#125). Once the new
  # venv is linked, a plain pre-scheme `venv` directory and the venvs of earlier locks are removed.
  cgr=$subjects/cgr
  ident() { if [ "$locked" = 1 ]; then cat "$qa/docker/requirements.lock"; else echo "unlocked $cgr_version"; fi; command -v "$py"; "$py" -V; }
  lockid=$(ident | hash12)
  target=$cgr/venv-$lockid
  step "code-graph-rag $cgr_version -> $cgr/venv (-> venv-$lockid)"
  # reused only if its interpreter still runs (a venv's python is a link to the one it was made from)
  if [ "$(readlink "$cgr/venv" 2>/dev/null)" = "venv-$lockid" ] && [ -x "$target/bin/cgr" ] && "$target/bin/python" -c '' >/dev/null 2>&1; then
    echo "  already installed from this lock"
  else
    run rm -rf "$target"
    run mkdir -p "$cgr"
    run "$py" -m venv "$target"
    if [ "$locked" = 1 ]; then
      run "$target/bin/pip" install -q --only-binary=:all: --require-hashes -r "$qa/docker/requirements.lock"
    else
      echo "setup: --unlocked: installing code-graph-rag $cgr_version with floating dependencies" >&2
      run "$target/bin/pip" install -q "code-graph-rag[treesitter-full]==$cgr_version"
    fi
    # an older install may be a plain directory; replace it only now that the new one works
    if [ -d "$cgr/venv" ] && [ ! -L "$cgr/venv" ]; then run rm -rf "$cgr/venv"; fi
    run ln -sfn "venv-$lockid" "$cgr/venv"
    # venvs from earlier locks are no longer linked; remove them
    for old in "$cgr"/venv-*; do [ "$old" = "$target" ] || [ ! -d "$old" ] || run rm -rf "$old"; done
  fi
fi
if [ "$do_cbm" = 1 ]; then
  dest=$subjects/codebase-memory-mcp
  step "codebase-memory-mcp $cbm_version -> $dest"
  if [ "$dry" = 1 ]; then
    echo "  would run: download v$cbm_version linux-amd64, check sha256 $cbm_sha256, extract the binary"
  else
    tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
    curl -fsSL --retry 3 --max-time 300 -o "$tmp/cbm.tar.gz" \
      "https://github.com/DeusData/codebase-memory-mcp/releases/download/v$cbm_version/codebase-memory-mcp-linux-amd64.tar.gz"
    got=$(sha256sum "$tmp/cbm.tar.gz" | awk '{print $1}')
    [ "$got" = "$cbm_sha256" ] || { echo "setup: codebase-memory-mcp checksum mismatch: got $got" >&2; exit 1; }
    mkdir -p "$dest"
    tar xzf "$tmp/cbm.tar.gz" -C "$dest" codebase-memory-mcp LICENSE
  fi
fi
if [ "$do_crg" = 1 ]; then
  # code-review-graph 2.4.0, core only; the lock pins every dependency with all of its wheel hashes.
  # Each lock gets its own fresh venv (installing over an old one would keep packages the lock does
  # not list), and `venv` is switched to it only after pip succeeds, so a failed install keeps the
  # working one. A venv cannot be renamed (its scripts name their interpreter by path), hence the link.
  crg=$subjects/code-review-graph
  # the venv's identity: the lock and the interpreter it is made from
  ident() { cat "$qa/docker/crg-requirements.lock"; command -v "$py"; "$py" -V; }
  lockid=$(ident | hash12)
  target=$crg/venv-$lockid
  step "code-review-graph 2.4.0 -> $crg/venv (-> venv-$lockid)"
  if [ "$(readlink "$crg/venv" 2>/dev/null)" = "venv-$lockid" ] && "$target/bin/code-review-graph" --version >/dev/null 2>&1; then
    echo "  already installed from this lock"
  else
    run rm -rf "$target"
    run mkdir -p "$crg"
    run "$py" -m venv "$target"
    run "$target/bin/pip" install -q --only-binary=:all: --require-hashes -r "$qa/docker/crg-requirements.lock"
    # an older install may be a plain directory; replace it only now that the new one works
    if [ -d "$crg/venv" ] && [ ! -L "$crg/venv" ]; then run rm -rf "$crg/venv"; fi
    run ln -sfn "venv-$lockid" "$crg/venv"
    # venvs from earlier locks are no longer linked; remove them
    for old in "$crg"/venv-*; do [ "$old" = "$target" ] || [ ! -d "$old" ] || run rm -rf "$old"; done
  fi
fi
if [ "$do_cgc" = 1 ]; then
  # CodeGraphContext (#373), by the scheme of code-review-graph above. It would download its tree-sitter parsers on first
  # use, which the sandbox does not allow, so that release file is fetched here, checked against docker/cgc-parsers.sha256
  # and unpacked into the venv (<venv>/parsers, for TREE_SITTER_LANGUAGE_PACK_LIBS_DIR): one link switches both. All of
  # its parsers are needed: a repository with one file of a language whose parser is missing fails to index.
  cgc=$subjects/codegraphcontext
  lock=$qa/docker/cgc-requirements.lock
  # versions are read from the lock, so the parsers are always those of the locked package
  locked_version() { sed -n "s/^$1==\([0-9][0-9A-Za-z.]*\).*/\1/p" "$lock"; }
  cgc_version=$(locked_version codegraphcontext)
  pack_version=$(locked_version tree-sitter-language-pack)
  read -r parsers_sha256 parsers < "$qa/docker/cgc-parsers.sha256"
  ident() { cat "$lock" "$qa/docker/cgc-parsers.sha256"; command -v "$py"; "$py" -V; }
  lockid=$(ident | hash12)
  target=$cgc/venv-$lockid
  step "CodeGraphContext $cgc_version, parsers $pack_version -> $cgc/venv (-> venv-$lockid)"
  # its own command is not run here: it writes its settings into HOME
  if [ "$(readlink "$cgc/venv" 2>/dev/null)" = "venv-$lockid" ] && [ -x "$target/bin/cgc" ] && [ -d "$target/parsers" ] && "$target/bin/python" -c '' >/dev/null 2>&1; then
    echo "  already installed from this lock"
  elif [ "$dry" = 1 ]; then
    echo "  would run: download $parsers of tree-sitter-language-pack v$pack_version, check sha256 $parsers_sha256"
    echo "  would run: install $lock into $target, unpack the parsers there, link $cgc/venv to it"
  else
    cgc_tmp=$(mktemp -d); trap 'rm -rf "$tmp" "$cgc_tmp"' EXIT
    curl -fsSL --retry 3 --max-time 300 -o "$cgc_tmp/parsers.tar.zst" \
      "https://github.com/xberg-io/tree-sitter-language-pack/releases/download/v$pack_version/$parsers"
    got=$(sha256 < "$cgc_tmp/parsers.tar.zst")
    [ "$got" = "$parsers_sha256" ] || { echo "setup: CodeGraphContext parsers checksum mismatch: got $got" >&2; exit 1; }
    # a rebuild of the linked venv: no link until it is whole, or a failed one would pass for an install next time. An older
    # install under another name stays linked until then.
    if [ "$(readlink "$cgc/venv" 2>/dev/null)" = "venv-$lockid" ]; then rm "$cgc/venv"; fi
    rm -rf "$target"
    mkdir -p "$cgc"
    "$py" -m venv "$target"
    # --no-deps: the lock lists everything but one unused dependency (its header says which)
    "$target/bin/pip" install -q --no-deps --only-binary=:all: --require-hashes -r "$lock"
    mkdir "$target/parsers"
    zstd -dc "$cgc_tmp/parsers.tar.zst" | tar xf - --no-same-owner -C "$target/parsers"
    if [ -d "$cgc/venv" ] && [ ! -L "$cgc/venv" ]; then rm -rf "$cgc/venv"; fi   # a plain directory, as above
    ln -sfn "venv-$lockid" "$cgc/venv"
    for old in "$cgc"/venv-*; do [ "$old" = "$target" ] || [ ! -d "$old" ] || rm -rf "$old"; done
  fi
fi
if [ "$do_sandbox" = 1 ]; then
  # The docker isolation backend (lib/sandbox.ts), used where `unshare -rn` does not work. Skipped
  # without docker, which leaves the subjects running with network access there (SECURITY.md).
  if [ "$(uname -s)" = Linux ] && command -v docker >/dev/null && docker info >/dev/null 2>&1; then
    step "sandbox image graph-assay-sandbox:1 (docker/sandbox.Dockerfile)"
    # a failed build warns instead of failing setup: the subjects are installed and work under unshare
    run docker build -q -t graph-assay-sandbox:1 -f "$qa/docker/sandbox.Dockerfile" "$qa/docker" \
      || echo "setup: sandbox image build failed; subjects run without the docker isolation backend (SECURITY.md)" >&2
  else
    echo "setup: no usable docker; sandbox image not built (pass --no-sandbox to silence)" >&2
  fi
fi
step "done; check with: node $qa/bin/graph-assay config"
