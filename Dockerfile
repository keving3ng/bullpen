# Self-contained: builds and tests from source, so Keg can build any commit's tarball as it is
# (gated self-deploy, keg-config SELF-DEPLOY.md). The tests run in the build stage, and the final
# stage copies from it, so an image only exists when the tests pass. No network or secrets in tests.
FROM node:24-bookworm-slim AS build
RUN apt-get update \
 && apt-get install -y --no-install-recommends git python3 ca-certificates \
 && apt-get clean
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json Dockerfile ./
COPY src ./src
COPY test ./test
COPY config ./config
RUN npm test
RUN npm prune --omit=dev

FROM node:24-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git python3 ca-certificates tini \
 && apt-get clean

RUN npm i -g @anthropic-ai/claude-code@2.1.332

# Coordinators run as this unprivileged user (Ruling R16); the Bullpen main process stays root
# so it can keep the DB, Leon's sessions and the secret-id file root-only. No Docker socket.
RUN groupadd -g 1001 coord \
 && useradd -u 1001 -g 1001 -M -d /nonexistent -s /usr/sbin/nologin coord

WORKDIR /app
COPY --from=build /src/package.json /src/package-lock.json ./
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/dist ./dist
COPY config ./config

RUN mkdir -p /data && chmod 0711 /data
ENV NODE_ENV=production
ENV BULLPEN_COORD_UID=1001 BULLPEN_COORD_GID=1001
VOLUME /data
EXPOSE 8410
# tini as PID 1 reaps orphaned coordinator subprocesses and forwards signals to node.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/main.js"]
