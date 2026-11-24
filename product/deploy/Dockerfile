FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit && npm cache clean --force
COPY src src
COPY connector connector
COPY public public
COPY db db
COPY bin/migrate.js bin/migrate.js
USER node
CMD ["node","src/server.js"]
