# syntax=docker/dockerfile:1.7
# ---------- 1) Web-Frontend bauen ----------
FROM node:22-alpine AS web
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

# ---------- 2) Rust-Server (statisch, musl) ----------
FROM rust:1-alpine AS server
RUN apk add --no-cache musl-dev
WORKDIR /src
COPY server/ server/
COPY --from=web /src/web/dist web/dist
WORKDIR /src/server
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/server/target \
    cargo build --release --locked && cp target/release/knowdock /knowdock
RUN mkdir -p /out/data && chown -R 65532:65532 /out/data

# ---------- 3) Laufzeit: leeres Image ----------
FROM scratch
COPY --from=server /knowdock /knowdock
COPY --from=server --chown=65532:65532 /out/data /data
USER 65532:65532
ENV KNOWDOCK_ADDR=0.0.0.0:8080 KNOWDOCK_DATA=/data
EXPOSE 8080
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s CMD ["/knowdock", "healthcheck"]
ENTRYPOINT ["/knowdock"]
