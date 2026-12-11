FROM public.ecr.aws/docker/library/golang:1.23 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/stub-enclave .

FROM public.ecr.aws/docker/library/debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends socat iproute2 && rm -rf /var/lib/apt/lists/*
COPY --from=build /out/stub-enclave /usr/local/bin/stub-enclave
COPY start.sh /start.sh
RUN chmod +x /start.sh
CMD ["/start.sh"]
