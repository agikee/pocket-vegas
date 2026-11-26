# The server, guest launcher, Node runtime and installed production dependencies
# come from the candidate. PostgreSQL tools and Python are test-only.
ARG PV_PRODUCT_IMAGE=pocketvegas-product:qualification
FROM ${PV_PRODUCT_IMAGE} AS candidate
FROM postgres:17-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends python3 && rm -rf /var/lib/apt/lists/*
COPY --from=candidate /usr/local/bin/node /usr/local/bin/node
COPY --from=candidate /usr/local/bin/pv-room-node /app/.local/bin/pv-room-node
COPY --from=candidate /app /app
WORKDIR /app
USER postgres
ENTRYPOINT ["/usr/local/bin/node"]
