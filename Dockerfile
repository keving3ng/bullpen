FROM node:24-bookworm-slim AS deps
RUN apt-get update \
 && apt-get install -y --no-install-recommends git python3 ca-certificates \
 && apt-get clean
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci

FROM deps AS build
COPY tsconfig.json ./
COPY src ./src
COPY web ./web
COPY scripts ./scripts
RUN npm run build
RUN npm prune --omit=dev

FROM deps AS test
COPY tsconfig.json Dockerfile eslint.config.mjs knip.json ./
COPY src ./src
COPY web ./web
COPY scripts ./scripts
COPY test ./test
COPY config ./config
RUN npm test

FROM test AS test-user
RUN chown -R node:node /src
USER node
RUN npm test
RUN touch /tmp/tests-passed

FROM node:24-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git python3 ca-certificates tini gh chromium fonts-dejavu-core \
 && apt-get clean

RUN npm i -g @anthropic-ai/claude-code@2.1.358 @openai/codex@0.177.1

COPY --from=ghcr.io/astral-sh/uv:0.11.2 /uv /uvx /usr/local/bin/

RUN groupadd -g 1001 coord \
 && useradd -u 1001 -g 1001 -M -d /nonexistent -s /usr/sbin/nologin coord
RUN groupadd -g 1002 coordg \
 && useradd -u 1002 -g 1002 -M -d /nonexistent -s /usr/sbin/nologin coordg

RUN groupadd -g 1003 coordp \
 && useradd -u 1003 -g 1003 -M -d /nonexistent -s /usr/sbin/nologin coordp

RUN groupadd -g 1004 coordshot \
 && useradd -u 1004 -g 1004 -M -d /nonexistent -s /usr/sbin/nologin coordshot

RUN groupadd -g 1005 coorddeps \
 && useradd -u 1005 -g 1005 -M -d /nonexistent -s /usr/sbin/nologin coorddeps

RUN groupadd -g 1006 codexer \
 && useradd -u 1006 -g 1006 -M -d /data/codex -s /usr/sbin/nologin codexer
RUN groupadd -g 1007 codexgit \
 && useradd -u 1007 -g 1007 -M -d /nonexistent -s /usr/sbin/nologin codexgit
RUN groupadd -g 1008 coordjob \
 && useradd -u 1008 -g 1008 -M -d /nonexistent -s /usr/sbin/nologin coordjob
RUN groupadd -g 1009 coordrel \
 && useradd -u 1009 -g 1009 -M -d /nonexistent -s /usr/sbin/nologin coordrel
RUN groupadd -g 1010 releaser \
 && useradd -u 1010 -g 1010 -M -d /nonexistent -s /usr/sbin/nologin releaser
RUN groupadd -g 1011 uploader \
 && useradd -u 1011 -g 1011 -M -d /nonexistent -s /usr/sbin/nologin uploader

WORKDIR /app
COPY --from=test-user /tmp/tests-passed /tmp/tests-passed
COPY --from=build /src/package.json /src/package-lock.json ./
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/dist ./dist
COPY config ./config

RUN mkdir -p /data && chmod 0711 /data
ENV NODE_ENV=production
ENV BULLPEN_COORD_UID=1001 BULLPEN_COORD_GID=1001
ENV BULLPEN_GUARDED_COORD_UID=1002 BULLPEN_GUARDED_COORD_GID=1002
ENV BULLPEN_PROTOTYPE_COORD_UID=1003 BULLPEN_PROTOTYPE_COORD_GID=1003
ENV BULLPEN_SCREENSHOT_UID=1004 BULLPEN_SCREENSHOT_GID=1004
ENV BULLPEN_DEPS_UID=1005 BULLPEN_DEPS_GID=1005
ENV BULLPEN_CHATGPT_UID=1006 BULLPEN_CHATGPT_GID=1006
ENV BULLPEN_CHATGPT_GIT_UID=1007 BULLPEN_CHATGPT_GIT_GID=1007
ENV BULLPEN_JOB_UID=1008 BULLPEN_JOB_GID=1008
ENV BULLPEN_RELEASE_TEST_UID=1009 BULLPEN_RELEASE_TEST_GID=1009
ENV BULLPEN_RELEASE_UID=1010 BULLPEN_RELEASE_GID=1010
ENV BULLPEN_RELEASE_UPLOAD_UID=1011 BULLPEN_RELEASE_UPLOAD_GID=1011
VOLUME /data
EXPOSE 8410
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/main.js"]
