# linux/amd64 only: the wheel lock and SCIP release checksums target that platform.
# Every pin comes from pins.env as a build arg (#10):
#   tools/pins-args > /dev/null && docker build --platform linux/amd64 $(tools/pins-args) -t graph-assay-repro .
# Each ARG is declared just before the step that uses it, so a changed pin rebuilds from that step on,
# as a changed literal would; a build without the pins fails at the first one. TECHNICAL.md, "Docker reproduction".
ARG PYTHON_IMAGE
ARG GO_IMAGE
ARG CGR_GO_IMAGE
ARG NODE_IMAGE
FROM --platform=linux/amd64 ${PYTHON_IMAGE} AS python
FROM --platform=linux/amd64 ${GO_IMAGE} AS go
# code-graph-rag's Go type checker asks for Go 1.27.2 or newer (CGR_GO_IMAGE); scip-go uses GO_IMAGE's Go (also 1.27.2).
FROM --platform=linux/amd64 ${CGR_GO_IMAGE} AS cgrgo
FROM --platform=linux/amd64 ${NODE_IMAGE}

# A dated Debian archive pins the complete apt dependency closure.
ARG DEBIAN_SNAPSHOT
RUN test -n "$DEBIAN_SNAPSHOT" && rm -f /etc/apt/sources.list.d/* && \
    printf 'deb [check-valid-until=no] https://snapshot.debian.org/archive/debian/%s bookworm main\n' "$DEBIAN_SNAPSHOT" > /etc/apt/sources.list && \
    apt-get update && apt-get install -y --no-install-recommends rsync time util-linux && \
    rm -rf /var/lib/apt/lists/*
COPY --from=python /usr/local/ /usr/local/
COPY --from=go /usr/local/go/ /usr/local/go/
COPY --from=cgrgo /usr/local/go/ /opt/subjects/cgr/go/
ENV PATH="/usr/local/go/bin:/usr/local/bin:/usr/bin:/bin" \
    CODEGRAPH_BUILD=/opt/codegraph/dist/bin/codegraph.js \
    CODEGRAPH_KERNEL=0 CODEGRAPH_NO_TELEMETRY=1 DO_NOT_TRACK=1 NODE_NO_WARNINGS=1 \
    ORACLE_TOOLS=/opt/oracle-tools SCIP_BIN=/opt/oracle-tools/scip \
    CGQA_SUBJECTS=/opt/subjects GOTOOLCHAIN=local \
    CGQA_CGR_GO=/opt/subjects/cgr/go CGQA_CGR_GOMODCACHE=/opt/subjects/cgr/gomod

# scip-typescript, scip-python and the TypeScript the oracle loads, in $ORACLE_TOOLS/npm-<hash>: the tree lib/npm-tree.ts
# names for docker/package*.json, as on a host (#173); the checkout copied below names the same one. Only the helper
# and the lock are copied here, so a change elsewhere does not rebuild this layer.
COPY docker/package*.json /opt/oracle-npm/docker/
COPY lib/npm-tree.ts lib/package.json /opt/oracle-npm/lib/
RUN t="$ORACLE_TOOLS/$(node /opt/oracle-npm/lib/npm-tree.ts --lock /opt/oracle-npm)" && mkdir -p "$t" && \
    cp /opt/oracle-npm/docker/package*.json "$t/" && cd "$t" && npm ci --ignore-scripts --no-audit --no-fund && rm -rf /opt/oracle-npm
ARG SCIP_GO_VERSION
ARG SCIP_GO_SHA256
ARG SCIP_VERSION
ARG SCIP_SHA256
RUN test -n "$SCIP_GO_VERSION" -a -n "$SCIP_GO_SHA256" -a -n "$SCIP_VERSION" -a -n "$SCIP_SHA256" && \
    curl -fsSL https://github.com/scip-code/scip-go/releases/download/$SCIP_GO_VERSION/scip-go-linux-amd64.tar.gz -o /tmp/scip-go.tgz && \
    echo "$SCIP_GO_SHA256  /tmp/scip-go.tgz" | sha256sum -c - && \
    tar -xzf /tmp/scip-go.tgz -C /opt/oracle-tools scip-go && \
    curl -fsSL https://github.com/scip-code/scip/releases/download/$SCIP_VERSION/scip-linux-amd64.tar.gz -o /tmp/scip.tgz && \
    echo "$SCIP_SHA256  /tmp/scip.tgz" | sha256sum -c - && \
    tar -xzf /tmp/scip.tgz -C /opt/oracle-tools scip && rm /tmp/scip*.tgz
COPY docker/requirements.lock /opt/requirements.lock
RUN python3 -m venv /opt/subjects/cgr/venv && \
    /opt/subjects/cgr/venv/bin/pip install --no-cache-dir --only-binary=:all: --require-hashes -r /opt/requirements.lock
# The checker's own modules, verified against the go.sum the wheel ships; tools/repro.ts adds each Go repo's.
RUN cd /opt/subjects/cgr/venv/lib/python3.12/site-packages/codebase_rag/parsers/go_frontend/gotypes && \
    GOMODCACHE=$CGQA_CGR_GOMODCACHE /opt/subjects/cgr/go/bin/go mod download all

ARG CODEGRAPH_COMMIT
RUN test -n "$CODEGRAPH_COMMIT" && git init -q /opt/codegraph && \
    git -C /opt/codegraph fetch -q --depth 1 https://github.com/colbymchenry/codegraph.git "$CODEGRAPH_COMMIT" && \
    git -C /opt/codegraph checkout -q --detach FETCH_HEAD && \
    cd /opt/codegraph && npm ci --no-audit --no-fund && npm run build

# codebase-memory-mcp and code-review-graph at pins.env's versions (TECHNICAL.md; codebase-memory-mcp's
# portable build, as the plain one needs glibc 2.38 and this image has 2.36); after the canonical
# subjects, so their layers never rebuild for these.
ARG CBM_VERSION
ARG CBM_PORTABLE_SHA256
RUN test -n "$CBM_VERSION" -a -n "$CBM_PORTABLE_SHA256" && mkdir -p /opt/subjects/codebase-memory-mcp && \
    curl -fsSL https://github.com/DeusData/codebase-memory-mcp/releases/download/v$CBM_VERSION/codebase-memory-mcp-linux-amd64-portable.tar.gz -o /tmp/cbm.tgz && \
    echo "$CBM_PORTABLE_SHA256  /tmp/cbm.tgz" | sha256sum -c - && \
    tar -xzf /tmp/cbm.tgz -C /opt/subjects/codebase-memory-mcp codebase-memory-mcp LICENSE && rm /tmp/cbm.tgz
COPY docker/crg-requirements.lock /opt/crg-requirements.lock
RUN python3 -m venv /opt/subjects/code-review-graph/venv && \
    /opt/subjects/code-review-graph/venv/bin/pip install --no-cache-dir --only-binary=:all: --require-hashes -r /opt/crg-requirements.lock

# The image is what pins.env says: every build arg the Dockerfile took must equal its pin there, and the file
# must parse (tools/pins-args --check), so the pins.env the manifest hashes is the one the image was built from.
# The check is a RUN of its own: no later line of the same RUN can discard its status (#131).
ARG PYTHON_IMAGE
ARG GO_IMAGE
ARG CGR_GO_IMAGE
ARG NODE_IMAGE
COPY pins.env tools/pins-args /opt/pins/
RUN /opt/pins/pins-args --check /opt/pins/pins.env
# Not root (#10): uid 1000, or the caller's own with `docker run --user "$(id -u):$(id -g)"`, which writes
# /results as the host user (mounted there; nothing else is writable at /results). HOME and the caches are
# writable by any uid, and so are the directories of code-graph-rag's Go module cache, which the run adds each Go repo's modules
# to; the image's tools and this checkout stay root-owned and read-only to the run. git trusts the root-owned
# codegraph checkout for every uid, so a run's manifest still names the codegraph commit it measured (#133).
RUN mkdir -p -m 1777 /tmp/home /tmp/cache && mkdir -p /opt/graph-assay && \
    find "$CGQA_CGR_GOMODCACHE" -type d -exec chmod a+rwx {} + && \
    git config --system --add safe.directory /opt/codegraph
ENV HOME=/tmp/home XDG_CACHE_HOME=/tmp/cache
USER 1000:1000
WORKDIR /opt/graph-assay
COPY . .
ENTRYPOINT ["node", "tools/repro.ts"]
