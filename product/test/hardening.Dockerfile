# The Rust binaries, guest sandbox, and static assets come from the candidate image.
# PostgreSQL tools and Python are test-only.
ARG PV_PRODUCT_IMAGE=pocketvegas-product:qualification
FROM ${PV_PRODUCT_IMAGE} AS candidate
FROM postgres:17-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends python3 && rm -rf /var/lib/apt/lists/*
COPY --from=candidate /usr/local/bin/pv-api /usr/local/bin/pv-api
COPY --from=candidate /usr/local/bin/pv-room /usr/local/bin/pv-room
COPY --from=candidate /usr/local/bin/pv-room-guest /usr/local/bin/pv-room-guest
COPY --from=candidate /usr/local/bin/pv-admin /usr/local/bin/pv-admin
COPY --from=candidate /usr/local/bin/pocketvegas /usr/local/bin/pocketvegas
COPY --from=candidate /app /app
WORKDIR /app
USER postgres
ENTRYPOINT ["/usr/local/bin/pv-room-guest"]
