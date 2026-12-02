# linux/amd64 only: the wheel lock and SCIP release checksums target that platform.
# Pins and provenance: TECHNICAL.md, "Docker reproduction".
FROM --platform=linux/amd64 python:3.12.12-bookworm@sha256:c0abd0758831ad99b7a29e0c1a875da9c4abb9a2e3f21e2eeb585dbcadfb6cd0 AS python
FROM --platform=linux/amd64 golang:1.25.4-bookworm@sha256:e17419604b6d1f9bc245694425f0ec9b1b53685c80850900a376fb10cb0f70cb AS go
# code-graph-rag's Go type checker asks for Go 1.27.2 or newer; scip-go keeps the image's Go above.
FROM --platform=linux/amd64 golang:1.27.2-bookworm@sha256:5cf287a799e6b94384bad13d16b14904c531f51ba65792237e122ce42b392f61 AS cgrgo
FROM --platform=linux/amd64 node:22.23.2-bookworm@sha256:dd5847a04b0deee391fa145f1f4c6d214196668b6bcc7988ebed67249f226844

# A dated Debian archive pins the complete apt dependency closure.
RUN rm -f /etc/apt/sources.list.d/* && \
    printf 'deb [check-valid-until=no] https://snapshot.debian.org/archive/debian/20251118T000000Z bookworm main\n' > /etc/apt/sources.list && \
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

COPY docker/package*.json /opt/oracle-tools/
RUN cd /opt/oracle-tools && npm ci --ignore-scripts --no-audit --no-fund
RUN curl -fsSL https://github.com/scip-code/scip-go/releases/download/v0.2.8/scip-go-linux-amd64.tar.gz -o /tmp/scip-go.tgz && \
    echo '22d6d55b85341c650e92fc278a62cc4c57dc5800c386e199c2b999f8605dd32a  /tmp/scip-go.tgz' | sha256sum -c - && \
    tar -xzf /tmp/scip-go.tgz -C /opt/oracle-tools scip-go && \
    curl -fsSL https://github.com/scip-code/scip/releases/download/v0.10.0/scip-linux-amd64.tar.gz -o /tmp/scip.tgz && \
    echo 'eeb28ebbff443c01609fb1691809958f3f0c7a8651af689a5bc8560061cd8ab0  /tmp/scip.tgz' | sha256sum -c - && \
    tar -xzf /tmp/scip.tgz -C /opt/oracle-tools scip && rm /tmp/scip*.tgz
COPY docker/requirements.lock /opt/requirements.lock
RUN python3 -m venv /opt/subjects/cgr/venv && \
    /opt/subjects/cgr/venv/bin/pip install --no-cache-dir --only-binary=:all: --require-hashes -r /opt/requirements.lock
# The checker's own modules, verified against the go.sum the wheel ships; tools/repro.ts adds each Go repo's.
RUN cd /opt/subjects/cgr/venv/lib/python3.12/site-packages/codebase_rag/parsers/go_frontend/gotypes && \
    GOMODCACHE=$CGQA_CGR_GOMODCACHE /opt/subjects/cgr/go/bin/go mod download all

RUN git init -q /opt/codegraph && \
    git -C /opt/codegraph fetch -q --depth 1 https://github.com/colbymchenry/codegraph.git 147fe290bf944d8ce380d85bdeb55e90142723c0 && \
    git -C /opt/codegraph checkout -q --detach FETCH_HEAD && \
    cd /opt/codegraph && npm ci --no-audit --no-fund && npm run build

# codebase-memory-mcp and code-review-graph at tools/setup.sh's versions (TECHNICAL.md; codebase-memory-mcp's
# portable build, as the plain one needs glibc 2.38 and this image has 2.36); after the canonical
# subjects, so their layers never rebuild for these.
RUN mkdir -p /opt/subjects/codebase-memory-mcp && \
    curl -fsSL https://github.com/DeusData/codebase-memory-mcp/releases/download/v0.12.1/codebase-memory-mcp-linux-amd64-portable.tar.gz -o /tmp/cbm.tgz && \
    echo '8c3d0341064301e78ecc84cf7348d4e2c6562a0f57448243ea560aaa34de36c1  /tmp/cbm.tgz' | sha256sum -c - && \
    tar -xzf /tmp/cbm.tgz -C /opt/subjects/codebase-memory-mcp codebase-memory-mcp LICENSE && rm /tmp/cbm.tgz
COPY docker/crg-requirements.lock /opt/crg-requirements.lock
RUN python3 -m venv /opt/subjects/code-review-graph/venv && \
    /opt/subjects/code-review-graph/venv/bin/pip install --no-cache-dir --only-binary=:all: --require-hashes -r /opt/crg-requirements.lock

WORKDIR /opt/graph-assay
COPY . .
ENTRYPOINT ["node", "tools/repro.ts"]
