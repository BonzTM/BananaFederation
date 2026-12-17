FROM node:24-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS base
WORKDIR /app

FROM base AS dependencies
RUN corepack enable && corepack prepare pnpm@10.27.0 --activate
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY dashboard/package.json ./dashboard/package.json
# Build sqlite3 against the same libc and Node headers as the runtime.
ENV npm_config_nodedir=/usr/local npm_config_build_from_source=true

FROM dependencies AS production
RUN pnpm --filter bananafederation install --prod --frozen-lockfile \
    && node -e "require('sqlite3'); require('pg')"

FROM dependencies AS build
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
COPY dashboard ./dashboard
# Vite preserves mode bits on public assets from private checkouts.
RUN pnpm run build && pnpm --dir dashboard build \
    && chmod -R u=rwX,go=rX dashboard/dist

FROM base AS runtime
COPY --from=production /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/dashboard/dist ./dashboard/dist
COPY package.json LICENSE PROVENANCE.md ./
RUN chmod 0644 package.json LICENSE PROVENANCE.md \
    && mkdir -p /config && chown 1000:1000 /config
USER 1000:1000

ARG GIT_COMMIT
ARG APP_VERSION=0.1.0
ARG BUILD_DATE
LABEL org.opencontainers.image.title="BananaFederation" \
      org.opencontainers.image.source="https://github.com/BonzTM/BananaFederation" \
      org.opencontainers.image.version=$APP_VERSION \
      org.opencontainers.image.revision=$GIT_COMMIT \
      org.opencontainers.image.created=$BUILD_DATE \
      org.opencontainers.image.licenses="GPL-3.0-only"
ENV GIT_COMMIT=$GIT_COMMIT \
    REPO_URL=https://github.com/BonzTM/BananaFederation \
    APP_VERSION=$APP_VERSION \
    BF_CONFIG_PATH=/config \
    NODE_ENV=production
CMD ["node", "dist/index.js"]
