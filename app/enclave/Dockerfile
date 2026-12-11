# Build from app/:  docker build -t darkpool-enclave:latest enclave/
# Reproducible on purpose (PCR0 is the KMS key policy's allowlist): base image pinned by digest, vendored modules,
# -trimpath, no package installs in the final image, and every file in it gets mtime 0.
FROM public.ecr.aws/docker/library/golang@sha256:d2d2bc1c84f7e60d7d2438a3836ae7d0c847f4888464e7ec9ba3a1339a1ee804 AS build
WORKDIR /src
ENV CGO_ENABLED=0 GOFLAGS="-trimpath -mod=vendor" GOOS=linux GOARCH=amd64
COPY go.mod go.sum ./
COPY vendor ./vendor
COPY *.go ./
RUN go build -buildvcs=false -ldflags="-s -w -buildid=" -o /out/darkpool-enclave . \
 && mkdir -p /out/etc/ssl/certs && cp /etc/ssl/certs/ca-certificates.crt /out/etc/ssl/certs/ \
 && find /out -exec touch -h -d @0 {} +

FROM scratch
COPY --from=build /out/ /
ENTRYPOINT ["/darkpool-enclave", "--vsock-port", "5005"]
