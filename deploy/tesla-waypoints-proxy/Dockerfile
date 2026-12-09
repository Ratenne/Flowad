# syntax=docker/dockerfile:1
FROM --platform=$BUILDPLATFORM golang:1.27.4-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34 AS build
ARG TARGETOS
ARG TARGETARCH
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download && go mod verify
COPY main.go vcp.go diagnostics.go reference.go experimental.go python.go with-sdk.sh sdk-observer.patch ./
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH sh with-sdk.sh build -trimpath -buildvcs=false -ldflags="-s -w" -o /out/flowad-vcp .
FROM python:3.13.16-slim-bookworm@sha256:73aa5faee130c60da030e105ec971ccf57473fbd22ce73bd6fc9ba99a40b838d AS python
COPY python-common.lock python-1.24.0.lock python-1.25.0.lock /tmp/locks/
RUN for profile in 1.24.0 1.25.0; do \
    python -m venv "/opt/python/$profile" && \
    "/opt/python/$profile/bin/pip" install --disable-pip-version-check --no-cache-dir --only-binary=:all: --require-hashes -r "/tmp/locks/python-$profile.lock" && \
    "/opt/python/$profile/bin/pip" check || exit 1; \
  done

FROM python:3.13.16-slim-bookworm@sha256:73aa5faee130c60da030e105ec971ccf57473fbd22ce73bd6fc9ba99a40b838d
COPY --from=python /opt/python /opt/python
COPY python_reference.py /opt/flowad/python_reference.py
COPY --from=build /out/flowad-vcp /flowad-vcp
COPY TESLA-SDK-LICENSE /licenses/TESLA-SDK-LICENSE
USER 65532:65532
ENV PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s CMD ["/flowad-vcp","healthcheck"]
ENTRYPOINT ["/flowad-vcp"]
