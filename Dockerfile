FROM node:24-slim AS dependencies

RUN corepack enable && corepack prepare pnpm@10.27.0 --activate

WORKDIR /app

RUN apt-get update && apt-get install -y \
    python3 \
    make \
    g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package.json pnpm-lock.yaml* pnpm-workspace.yaml* ./
COPY dashboard/package.json ./dashboard/package.json
FROM dependencies AS build
RUN pnpm install --frozen-lockfile

COPY . .

RUN pnpm build
RUN pnpm --dir dashboard build

FROM dependencies AS production
# Build against the runtime libc. The prebuilt sqlite3 binary can require newer glibc.
RUN npm_config_nodedir=/usr/local npm_config_build_from_source=true pnpm --filter bifrost install --prod --frozen-lockfile
RUN node -e "require('sqlite3')"

FROM node:24-slim
WORKDIR /app
COPY --from=production /app/node_modules ./node_modules
COPY --from=build /app/package.json ./
COPY --from=build /app/dist ./dist
COPY --from=build /app/dashboard/dist ./dashboard/dist
RUN mkdir -p /config && chown 1000:1000 /config
USER 1000:1000

ARG GIT_COMMIT
ARG REPO_URL
ARG APP_VERSION

ENV GIT_COMMIT=$GIT_COMMIT
ENV REPO_URL=$REPO_URL
ENV APP_VERSION=$APP_VERSION
ENV BF_CONFIG_PATH=/config
ENV NODE_ENV=production

CMD ["node", "dist/index.js"]