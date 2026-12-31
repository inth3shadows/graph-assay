# What oracle/scip-rust.sh indexes a Rust repository in: the official image (rustc and cargo, git, make, a C compiler)
# with rust-analyzer and the standard library's sources of the same release. Rust's own release server keeps every
# release as it was, and rustup checks what it downloads against that release's manifest.
# The settings are here rather than in the script, so they are part of the image's name (a hash of this file).
FROM --platform=linux/amd64 rust:1.101.0@sha256:5acc77a1b13f4770295cabb9bec92ad15fea1f773af2e468a26af954b2fb31be
RUN rustup component add --toolchain 1.101.0-x86_64-unknown-linux-gnu rust-analyzer rust-src && install -d -m 1777 /work
# The cargo that rust-analyzer is told to use: a build's error output and exit code stay in /said for oracle/scip-rust.sh.
RUN printf '%s\n' '#!/bin/sh' '[ "$1" = check ] || exec cargo "$@"' 'cargo "$@" 2>> /said/heard; code=$?; echo "$code" >> /said/heard.exit; exit "$code"' \
  > /usr/local/bin/heard-cargo && chmod 755 /usr/local/bin/heard-cargo
# The same for the program that rust-analyzer runs macros in: when it ends early, rust-analyzer goes on without its macros
# and says nothing. rust-analyzer stops this one at the end of its run, and then there is no line. It keeps its file's name,
# because a macro can ask for that, and holds the only open ends of rust-analyzer's pipes, so that its end is seen at once.
RUN S=$(rustc --print sysroot) && mkdir "$S/server" && mv "$S/libexec/rust-analyzer-proc-macro-srv" "$S/server/" \
  && printf '%s\n' '#!/bin/sh' 'exec 3<&0' "$S/server/rust-analyzer-proc-macro-srv"' "$@" <&3 3<&- &' 'exec <&- >&- 3<&-' \
    'wait $!; echo "$?" >> /said/macros.exit' > "$S/libexec/rust-analyzer-proc-macro-srv" && chmod 755 "$S/libexec/rust-analyzer-proc-macro-srv"
# Each wins over the repository's own setting (rust-toolchain.toml, .cargo/config.toml): the toolchain, the platform and
# its linker, and no compiler wrapper (empty is none; a repository that asks for sccache would need it installed).
ENV RUSTUP_TOOLCHAIN=1.101.0-x86_64-unknown-linux-gnu \
    CARGO_BUILD_TARGET=x86_64-unknown-linux-gnu \
    CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER=cc \
    RUSTC_WRAPPER= RUSTC_WORKSPACE_WRAPPER= \
    CARGO_TERM_COLOR=never CARGO_NET_RETRY=5 CARGO_HOME=/packages HOME=/tmp LC_ALL=C.UTF-8
