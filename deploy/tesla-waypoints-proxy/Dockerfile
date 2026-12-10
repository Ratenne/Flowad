# syntax=docker/dockerfile:1
ARG FLOWAD_RUNTIME=proxy
FROM --platform=$BUILDPLATFORM golang:1.27.4-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34 AS build
ARG TARGETOS
ARG TARGETARCH
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download && go mod verify
COPY main.go config.go formats.go vcp.go simulator_fleet.go simulator_protocol.go simulator_reference.go simulator_python.go simulator_gateway.go ./
COPY config/ ./config/
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -mod=readonly -trimpath -buildvcs=false -ldflags="-s -w" -o /out/flowad-vcp .
FROM scratch AS proxy
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /out/flowad-vcp /flowad-vcp
COPY TESLA-SDK-LICENSE /licenses/TESLA-SDK-LICENSE
USER 65532:65532
ENV PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s CMD ["/flowad-vcp","healthcheck"]
ENTRYPOINT ["/flowad-vcp"]

FROM python:3.13.16-slim-bookworm@sha256:73aa5faee130c60da030e105ec971ccf57473fbd22ce73bd6fc9ba99a40b838d AS python-dependencies
COPY python-common.lock python-1.24.0.lock python-1.25.0.lock /tmp/locks/
RUN for version in 1.24.0 1.25.0; do \
    python -m venv "/opt/venv/$version" && \
    "/opt/venv/$version/bin/pip" install --disable-pip-version-check --no-cache-dir --only-binary=:all --require-hashes -r "/tmp/locks/python-$version.lock" && \
    "/opt/venv/$version/bin/pip" check || exit 1; done

FROM python:3.13.16-slim-bookworm@sha256:73aa5faee130c60da030e105ec971ccf57473fbd22ce73bd6fc9ba99a40b838d AS python-runtime
COPY --from=python-dependencies /opt/venv /opt/venv
COPY --from=proxy /flowad-vcp /flowad-vcp
COPY --from=proxy /licenses /licenses
COPY simulator_python.py /opt/flowad/simulator_python.py
USER 65532:65532
ENV PORT=8080
EXPOSE 8080
ENTRYPOINT ["/flowad-vcp", "python"]

FROM python-runtime AS simulator-hosted
COPY simulator_hosted.sh /opt/flowad/simulator_hosted.sh
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s CMD ["/flowad-vcp","healthcheck"]
ENTRYPOINT ["/bin/bash", "/opt/flowad/simulator_hosted.sh"]

FROM ${FLOWAD_RUNTIME} AS production
