FROM rust:1-bookworm AS rust-builder
WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY crates crates
RUN cargo build --release --workspace \
  && mkdir -p /out/bin /out/connect \
  && cp target/release/pv-api target/release/pv-room target/release/pv-room-guest \
        target/release/pv-admin target/release/pocketvegas /out/bin/ \
  && /out/bin/pocketvegas build-mcpb /out/connect /out/bin/pocketvegas

FROM node:24-bookworm-slim AS web-builder
WORKDIR /build/web
COPY web/package.json web/package-lock.json web/tsconfig.json web/build.ts ./
RUN npm ci --no-audit --no-fund
COPY public /build/public
COPY web/src ./src
RUN node build.ts --out-dir /out/web/assets

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --system --uid 10001 --home /nonexistent --shell /usr/sbin/nologin pocketvegas
WORKDIR /app
COPY --from=rust-builder /out/bin/ /usr/local/bin/
COPY --from=rust-builder /out/connect /app/dist/connect
COPY --from=web-builder /out/web/assets /app/dist/assets
COPY public /app/public
COPY db /app/db
ENV PV_WEB_DIR=/app/dist/assets \
    PV_CONNECT_DIR=/app/dist/connect \
    PV_ROOM_GUEST_BIN=/usr/local/bin/pv-room-guest
USER pocketvegas
CMD ["/usr/local/bin/pv-api"]
