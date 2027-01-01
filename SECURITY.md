# Security

## Threat model

graph-assay indexes source code it did not write: the public corpus, fixtures, and any repository
you point the oracle at. Treat every indexed repository as untrusted input. What runs against it:

- **What starts, and from where.** A tool under test starts only through `lib/sandbox.ts`, for its version (`--version`, from a new
  empty HOME that is all it can write) as for an index; codegraph's version is read from its checkout with `git`, and starts nothing
  of the tool. The limits of `unshare` and `none` below hold for a version too, and code-graph-rag and CodeGraphContext are not asked
  for theirs without isolation. graph-assay uses only the entries of `PATH` and `LD_LIBRARY_PATH` that start at the root, for itself and
  for all that it starts: any other (`.`, `node_modules/.bin`, an empty one) names the folder that a program stands in, which is often
  the repository under test. Your shell looks up `node` or `bash` before any code of graph-assay runs, so do not start it with such an
  entry from a folder you do not trust; `npm run` adds the folder's own `node_modules/.bin` by its full path, with the same effect.
- **The tools under test.** Every subject indexes in a temporary HOME, with telemetry off and an
  allowlisted environment (codegraph sees only paths, locale, `NODE_OPTIONS` and its own
  `CODEGRAPH_*` switches; code-graph-rag only PATH, locale and its sandbox HOME, and it runs from that HOME,
  not from the repository, so a `.env` the repository commits sets none of its settings, #168; code-review-graph also
  runs from its sandbox HOME, so the Python it starts imports no module from the repository; CodeGraphContext runs from its sandbox
  HOME with a fixed environment, and so does the step that reads its store), isolated by
  `lib/sandbox.ts`, the first of these that works:
  - `unshare -rn` (Linux with unprivileged user namespaces): no network, but the tool still runs
    with your user's file permissions.
  - A throwaway Docker container (`graph-assay-sandbox:1`, built by `tools/setup.sh`): no network, no
    capabilities, no new privileges, read-only root, your uid, and only these mounts: the indexed copy
    (`.git` included) and the tool's install read-only, the sandbox HOME and the tool's own output
    dir (codegraph `.codegraph`, code-graph-rag `.graph-assay`, code-review-graph's `.code-review-graph`
    marker) read-write. A repository that exploits
    a tool cannot reach the network, read your files outside those mounts, or change the copy the
    host later runs `git` and the oracle in (no planted `core.fsmonitor`, no source file swapped for a
    link). The host makes each output dir itself, removing a link or file the repository tracks at
    that path first, and refuses to mount read-write anything that resolves outside the copy (or is
    the copy). graph-assay refuses the tool's output if it holds anything but plain files and directories
    (`lib/sandbox.ts` `vet`). The output dirs start with a dot, so the SCIP indexers, which run on the
    copy afterwards, do not read them. This is the path on Ubuntu 24.04, whose AppArmor policy blocks
    unprivileged user namespaces; do not lift that policy for `unshare` (it would let any process
    create user namespaces). Being in the `docker` group is itself root-equivalent on the host.
  - Neither (macOS, or no image): codegraph, codebase-memory-mcp and code-review-graph run with
    network access and your file permissions; code-graph-rag and CodeGraphContext refuse to run.
  Each is tried once, for at most 30 seconds. One that is certainly not there (no such program, a refusal by the system, no
  such image) is passed over. When there is no usable answer, as from a Docker daemon that is stopped or restarting, no tool starts, and
  the run says what was asked and what came back. `GRAPH_ASSAY_ISOLATION=unshare|docker|none` picks one without trying it; on a Mac
  with a Docker that you do not run, set it to `none`.

  The stores that codebase-memory-mcp and code-review-graph write are opened in the same sandbox, by a process of its own with limits on its
  time, its heap and the size of a file (#264); it can write `.graph-assay` and, for code-review-graph, the folder of the store. graph-assay
  then opens the copy that this process made. So with Docker the store never meets your files; under `unshare`, which cuts only the network, and
  with no isolation it is opened with your file permissions. The files of codegraph and code-graph-rag are opened by graph-assay itself.
- **Git in an indexed directory.** Git obeys settings it finds in a repository, and some of them name programs to run
  or put the files elsewhere. A directory without `.git` can be laid out so that git takes it for a repository. The
  measured tools' git (through a `.gitconfig` in the sandbox HOME, which `lib/sandbox.ts` writes before every run) and
  graph-assay's own git on a given directory run with `safe.bareRepository=explicit`, so git refuses such a directory
  before it reads its settings. This needs git 2.38 or newer: an older git ignores the setting without a message (the
  sandbox image has 2.43). `oracle/run.sh` runs git in its own clones only.
  Under `unshare`, or with no isolation, a tool or an indexer that a repository took over could write settings into the
  `.git` of the checkout it ran in, and the oracle's own git runs there afterwards (#388). So its git
  starts no file monitor and no hook (`SAFE_GIT` in `lib/sandbox.ts`), and `git diff` and `git checkout`, which run the
  filters a `.git` names, get the `.git` of a clone that no tool had. This is no isolation: under `unshare` such a tool still
  has your file permissions.
  `tools/repro-host.ts` (#388) gives each tool a container of its own for each repository, in which the fetched source is read-only and no
  other result is present, and scores in a container where no tool ran. There a tool that a repository took over can change
  its own graph of that repository and nothing else. A container is not a virtual machine.
  **A directory that arrives with its own `.git` is trusted, as git itself trusts it.** `git clone` copies none of
  the settings; unpacking an archive or copying a directory keeps them. So clone code you do not trust, and never run
  graph-assay on an unpacked or copied tree that holds a `.git`.
- **The SCIP indexers.** scip-typescript, scip-python and scip-go type-check the code without running
  it. They still parse untrusted input, so `oracle/run.sh` runs each through `oracle/sandboxed.ts`, the
  first of these that works (`GRAPH_ASSAY_INDEX_ISOLATION=bwrap|unshare|none` picks one):
  - bubblewrap (`bwrap`): the host filesystem read-only, so the indexer uses the host's own compilers,
    interpreters and packages and its index is the one an unisolated run makes; `$HOME`, `/tmp` and `/run`
    empty (the user's session bus and the docker socket live under `/run`) except the source checkout, the
    repository copy, the tool's install, the folders that you name in `GRAPH_ASSAY_INDEX_RO` and, for Python, the
    first `pip3` and `python3` on PATH with their interpreter's prefixes and user site-packages; no network;
    its own PID and IPC namespaces. The only writable host path is a fresh output dir; scip-typescript
    writes nothing into the copy. A project with no tsconfig gets an untracked `tsconfig.json` from the host
    before the run (`oracle/ts-infer.ts`: created exclusively, so never over or through an existing path or
    link), removed after it. The covering project of a repo with a root tsconfig (`oracle/ts-cover.ts`) and the
    `pyrightconfig.json` for scip-python replace a tracked file or link in a throwaway copy, never written through a link, and are removed with it or after the run. Other host directories (`/mnt`, `/media`, `/srv`, `/var/tmp`) stay readable, as does
    anything outside `$HOME` and `/tmp`. Links on the way to a bound path are made again inside the sandbox,
    so it resolves as on the host. A path that
    is, or leads through a link to, `$HOME`, `/tmp`, one of their ancestors, or anything under `/run`,
    `/proc`, `/dev` or `/sys` is never bound back; each path left out is logged.
    **A folder outside the checkout stays closed unless you name it.** A `.venv`, a line of a path file in it or a link in `node_modules` can lead
    anywhere, and a repository can hold or cause each of them, so who made it does not count. `GRAPH_ASSAY_INDEX_RO` takes absolute folders with `:`
    between them, each by its real path; not `$HOME`, `/tmp`, a folder above one of them, or one under `/run`, `/proc`, `/dev` or `/sys`. The run names what
    it did not open and prints the setting that opens it. Name a folder only for a repository you trust, and remember that an exported setting also holds for
    the next one. An entry of PATH that leads through the checkout to a closed folder is left out for the run, and so is the `bin` of a closed `.venv`. What else
    your PATH names stays readable, also where it lies in a folder that the run says it did not open: the folders of its first `node`, `python3`,
    `python`, `pip3` and `pip`, the prefixes and the user site-packages of these Pythons and of the one that pip starts with, and the folder that `go env GOROOT` names.
    So keep no folder of an untrusted checkout on PATH, an activated `.venv` included: its programs run with your rights before any sandbox, and what they link to is
    readable. Everything in the checkout is readable too: untracked files such as `.env`, and `.git`. Closed without being named: a link to a folder inside a
    `.venv` (its `lib`), a `.venv` that leads nowhere when the run starts, an npm link deeper than two levels in `node_modules` or with a name that is not UTF-8, a `node_modules` that is itself a link, and a link
    in a named folder that leads further out. In a checkout below a
    dot-dir of `$HOME`, what a link or a path file names there is not bound. Without bubblewrap none of this applies: the indexer has your file rights.
    The host takes only a plain file from it, and the run prints which isolation it got. Where `systemd-run --user` works, a
    user scope caps its memory (`ORACLE_INDEX_MEMORY`, default 16g), and the indexer never gets the bus
    address. On Ubuntu 24.04 bubblewrap needs an AppArmor profile granting it user namespaces (for a
    Homebrew bwrap, a profile naming its binary under Homebrew's `Cellar/bubblewrap/*/bin/` with `userns,`); do not lift the system-wide restriction instead.
  - `unshare -rn`: no network, your file permissions.
  - Neither: unisolated, with a warning.
  They are tried as a tool's are, and without a usable answer no indexer starts. A reference that is in the cache needs none, unless the checkout leads to a folder outside it, or its
  commit holds a `.venv` that the working tree lacks: the key depends on the answer then, and the run stops.
  Go modules are downloaded first, on the host (`go mod download`; no repository code runs), into
  graph-assay's own module cache, with the Go toolchain go.mod asks for (fetched there too when newer than
  yours); scip-go then reads them offline with that toolchain. A vendored repository needs no download; a
  failed one (a private module) is a warning, as before, and scip-go loads what it can. When the
  repository tracks a go.mod, go.sum, go.work or go.work.sum as a link, nothing is downloaded and the
  host's toolchain is used, so no file is read or written through it; likewise (checked by reading the files as text, no go command run) when a go.work `use` or a
  local `replace` names a directory outside the repository (read strictly: a line not in a plain form counts as outside), and go reads only the repository's own go.work (`GOWORK`); the go files the download changed
  are put back as committed. Go keeps its own caches as for any go command (the checksum database under
  `GOPATH`, telemetry counters under `~/.config/go`). The interpreters scip-python consults are asked for their prefixes with
  `-I -S`, so no path file's code runs on the host.
  **scip-java builds the project**, which runs that project's build plugins. It therefore runs only inside
  its own Docker image, pinned by digest, as your uid, with the repository mounted read-only, no capabilities, no
  new privileges, bounded processes and the same memory limit. The work happens on a copy, and every folder the
  build can write to is in memory and counts towards that limit, so none of its files reach your disk; the index, the
  only file taken out, is bounded too. A build that reaches the limit gives no index: the kernel notes that in the
  system's log, and the container ends within about a second. It keeps network access, because Maven and
  Gradle download the project's dependencies. Tried with Docker Engine on Linux with systemd only.
  **rust-analyzer runs the project's build scripts and procedural macros** (`oracle/scip-rust.sh`).
  It runs only in a Docker image built from one pinned by digest (`docker/scip-rust.Dockerfile`), as your uid, with no
  network, no capabilities, no new privileges and the same limits. The repository and the downloaded packages are mounted
  read-only, and the work happens on a copy inside the container, so no file of the host is open to it. As for
  scip-java, all its files are in memory and count towards the limit. What the host
  takes back, cargo's error output and the index, is bounded in size, read as data and printed without control characters.
  The packages are downloaded first, in a second container with a network and the same limits. cargo starts outside the
  repository there, because it would otherwise read the repository's `.cargo/config.toml` and run the compiler or wrapper
  that names. That container can reach what the host's network can, at the addresses the repository's manifests name.
  Both containers that run a repository's build (`oracle/container.sh`) end when a process runs out of memory, when the
  limit on processes is reached, and after six hours. A build cannot stop what watches them, and they are removed when
  the script ends, also after Ctrl-C or `kill`. `kill -9` of the script leaves its container for up to
  six hours, and the name of a Rust run's folder for packages, without its content.
  `oracle/scip-rust-test.sh` runs a package that tries each of these ways out.
  A repository can still forge its own index, as a Maven plugin can with scip-java: a reference is no evidence against
  a repository that sets out to deceive it.
- **The fixture check's JavaScript parse** (`tools/shrink.ts --check`) reads every JS file of a candidate
  and parses it with acorn in the graph-assay process, outside the sandbox. acorn is pure JavaScript that
  only builds a syntax tree: no candidate code, config or plugin is loaded or run, and `copyFixture`
  refuses symbolic links. The TypeScript baseline also parses source text in process to identify static
  imports. Compilation requires an offline sandbox (unshare or Docker).
- **Corpus setup.** Dependencies install with `npm ci --ignore-scripts` / `npm install --ignore-scripts`,
  so package install scripts do not run.
- **CI on GitHub's runners** (`.github/workflows/edgediff.yml`, `fixture-watch.yml`, `pr-watch.yml`). There bwrap and `unshare -rn`
  are blocked (Ubuntu 24.04's AppArmor policy) and the runner user has passwordless sudo, so code run on
  the host would be root on the VM, able to read the job's tokens from the runner process. All three
  run the code under test (a codegraph commit's npm scripts and build, every index and replay, and the
  scored comparison) only in a container with no capabilities, no new privileges, no docker socket, no runner
  environment, the checkout read-only and only its own directories mounted (`tools/ci-sandbox.sh` in
  edgediff, #199, and the fixture watch, #249; pr-watch's `sandbox` step). Each codegraph commit builds in its own container and sees
  only its own build directory; in the fixture watch each commit is also replayed in its own container, with only its own
  build and its own output directory, so one commit cannot write the other's result. edgediff's comparison runs both
  builds in one container, so there the new commit can affect the old one's numbers. With `tools/ci-sandbox.sh`, a container also has memory and process limits (so a runaway
  index cannot take the runner agent down), and its output reaches the runner only as regular files under
  50 MB, never through a symlink, copied after every sandbox container is removed: a step that times out
  or is cancelled kills the docker client but not the container, so each copy first removes them all
  (`tools/ci-sandbox.sh --stop`, which fails if one is left) and the copy itself refuses to run while one
  is up. Mounts on a runner must be directories made for the job under `RUNNER_TEMP` (not the runner's
  own `_*` directories, which hold the `GITHUB_ENV` file) or the oracle tools. Builds have the network (`npm ci`); the edgediff job
  indexes and the fixture watch replays offline. The scored comparison keeps the network, because each repository's setup
  (`npm ci --ignore-scripts`, `go mod download`) runs inside it, so its indexers can reach the network
  too, from a container that holds no credentials. Each job that uses `tools/ci-sandbox.sh` first checks
  those limits on the runner itself (`--probe`), and `lib/manifest-test.ts` fails if a line in one of
  those jobs runs code under test (a build, the built `codegraph.js`, a replay, the oracle, npm) other
  than as one sandbox call, touches a directory under `RUNNER_TEMP` on the host other than to make it,
  mount it, copy out of it with `--take`, fetch the corpus into it first, or keep it in a lower-case shell
  variable (never `PATH`, `HOME`, `BASH_ENV`, `NODE_OPTIONS` or an env entry), or copies before removing the
  containers. The test reads the workflow text: it follows `RUNNER_TEMP` in either spelling and the variables
  assigned from it, not a path built some other way (a helper script, `eval`, `bash -c '…'`). pr-watch's container has neither
  the probe nor that test, and its copy-out checks only the last path component.
- **Labelling** (`labels/`, optional) sends call-site snippets and repository excerpts to the model
  providers you configure (third-party model APIs). Never label a repository whose code may not leave your machine.
  A prompt injection in a corpus file could steer a labeller to read other local files, so where
  bubblewrap works (`oracle/sandboxed.ts`, the indexers' sandbox with the network kept) each labeller
  process sees `$HOME`, `/tmp` and `/run` empty, with only its repository copy, its CLI and its own
  credentials there: Claude Code's token in its environment; for Codex, a copy of its
  `auth.json`, kept in step with yours while a labeller runs (Codex rotates the login in it) and always under `/tmp`, which every labeller sees empty, or without one an API key in its environment.
  Nothing else in `CODEX_HOME` is bound or loaded, `config.toml` with its tokens for MCP servers and model providers
  included (#129). For the Python labellers "its CLI" includes every directory python imports from, and the whole source
  directory of a package installed with `pip install -e`. Otherwise a labeller can read its own login and nothing
  else of yours under those three (#9). The rest of the host filesystem stays
  readable, as for the indexers (`/etc`, `/opt`, `/srv`, `/mnt`, `/var`, other users' readable files):
  keep data you would not send to a model provider out of those places, or label in a container. The
  network is the host's, so a labeller with a shell tool (Codex) can reach services listening on
  localhost. Elsewhere `labels/run.ts` refuses to start
  unless `GRAPH_ASSAY_LABEL_SANDBOX=1` says it runs in a container or VM, or `--unsafe-host` accepts the
  risk. The unjudged-edge question (#258) is asked only in that sandbox, whatever those two say, and only after a check that it hides
  the answer key and the answers. Before labelling, each labeller's tool list is checked twice: the model's own answer, and for
  opus and the harness labellers the CLI's structured output (Claude Code's `stream-json` init event,
  harness_label.py `--tools`). Codex prints no tool list, so sol and astra rest on the first check.
  Codex labellers run with codex plugins and the user's codex hooks off, and refuse to start where `/etc/codex` holds
  anything, since Codex loads the settings, rules and skills there whatever its options say. Labeller processes get a minimal environment,
  and `graph-assay check` fails if any committed labelling file contains a home path or a credential
  pattern (`labels/data-scan-test.ts`).

Run graph-assay on code you are allowed to share with those tools, in an account without
credentials you would not hand to that code. The Docker reproduction (`Dockerfile`) is the
isolated path: no host credentials, tool installs or Docker socket are mounted, and it runs as uid 1000
(or yours, with `--user`), not root, with the tools under `/opt` read-only to it (#10). It still needs
`--security-opt seccomp=unconfined`, since the indexers' `unshare -rn` makes a network namespace, which
Docker's default seccomp profile refuses.

## Reporting a vulnerability

Report it privately through GitHub's "Report a vulnerability" form on this repository (Security →
Advisories), not in a public issue. Include the affected command, the input that triggers it, and
what it lets an attacker do. Expect an acknowledgement within a week.

## Out of scope

- Bugs in the tools under test or in the SCIP indexers: report those upstream. graph-assay's
  fixtures are the usual way to show them.
- Wrong or missing edges found by graph-assay. These are its output, not vulnerabilities.
- Anything that requires an attacker to already control your shell, config files or the
  `CGQA_*` / `ORACLE_*` environment.
