FROM node:24-bookworm AS guest-launcher
COPY src/room/guest-launch.c /tmp/guest-launch.c
RUN cc -O2 -Wall -Werror -o /pv-room-node /tmp/guest-launch.c

FROM node:24-bookworm-slim AS connector-build
WORKDIR /app
COPY package*.json ./
RUN npm ci --ignore-scripts --no-audit
COPY bin/build-connector.js bin/build-connector.js
COPY connector connector
RUN node bin/build-connector.js

FROM node:24-bookworm-slim
COPY --from=connector-build /app/.local/connect /app/.local/connect
COPY --from=guest-launcher /pv-room-node /usr/local/bin/pv-room-node
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit && npm cache clean --force
COPY src src
COPY connector connector
COPY public public
COPY db db
COPY bin/migrate.js bin/recover-accounts.js bin/moderate-owner.js bin/
USER node
CMD ["node","src/server.js"]
