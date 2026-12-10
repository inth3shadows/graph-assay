# The CI sandbox's image (#199, tools/ci-sandbox.sh): the Docker reproduction's toolchain (the first steps of the
# repository's Dockerfile: Node, Python and Go at pins.env's digests, rsync from a dated Debian archive) without the
# subjects, so the edgediff workflow builds, indexes and runs the oracle in the reproduction's environment rather
# than in whatever the runner image holds. Build it with the pins as build args:
#   tools/pins-args > /dev/null && docker build --platform linux/amd64 $(tools/pins-args) -t graph-assay-ci-sandbox:1 -f docker/ci-sandbox.Dockerfile docker
ARG PYTHON_IMAGE
ARG GO_IMAGE
ARG NODE_IMAGE
FROM --platform=linux/amd64 ${PYTHON_IMAGE} AS python
FROM --platform=linux/amd64 ${GO_IMAGE} AS go
FROM --platform=linux/amd64 ${NODE_IMAGE}

ARG DEBIAN_SNAPSHOT
RUN test -n "$DEBIAN_SNAPSHOT" && rm -f /etc/apt/sources.list.d/* && \
    printf 'deb [check-valid-until=no] https://snapshot.debian.org/archive/debian/%s bookworm main\n' "$DEBIAN_SNAPSHOT" > /etc/apt/sources.list && \
    apt-get update && apt-get install -y --no-install-recommends rsync time util-linux && \
    rm -rf /var/lib/apt/lists/*
COPY --from=python /usr/local/ /usr/local/
COPY --from=go /usr/local/go/ /usr/local/go/
ENV PATH="/usr/local/go/bin:/usr/local/bin:/usr/bin:/bin" GOTOOLCHAIN=local NODE_NO_WARNINGS=1
