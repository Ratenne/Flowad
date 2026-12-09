# syntax=docker/dockerfile:1
FROM --platform=$BUILDPLATFORM golang:1.27.4-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34 AS build
ARG TARGETOS
ARG TARGETARCH
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download && go mod verify
COPY main.go vcp.go diagnostics.go reference.go with-sdk.sh sdk-observer.patch ./
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH sh with-sdk.sh build -trimpath -buildvcs=false -ldflags="-s -w" -o /out/flowad-vcp .
FROM scratch
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /out/flowad-vcp /flowad-vcp
COPY TESLA-SDK-LICENSE /licenses/TESLA-SDK-LICENSE
USER 65532:65532
ENV PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s CMD ["/flowad-vcp","healthcheck"]
ENTRYPOINT ["/flowad-vcp"]
