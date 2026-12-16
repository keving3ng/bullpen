# Self-contained: builds and tests from source, so Keg can build any commit's tarball as it is
# (gated self-deploy, keg-config SELF-DEPLOY.md). No network or secrets in tests.
# The image is compiled in `build`, which never sees test/, and the tests run in a separate `test`
# stage. The final stage copies dist and node_modules only from `build`, so nothing a test does can
# reach the shipped code. It also copies a marker from `test`, so the image exists only when the
# tests pass.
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
# The browser UI (BULLPEN-14): npm run build bundles web/ into dist/web (index.html, assets/) with esbuild.
COPY web ./web
COPY scripts ./scripts
RUN npm run build
RUN npm prune --omit=dev

FROM deps AS test
# eslint.config.mjs and knip.json: npm test lints and checks for dead code first (BULLPEN-104, BULLPEN-108);
# the final image never sees them.
COPY tsconfig.json Dockerfile eslint.config.mjs knip.json ./
COPY src ./src
COPY web ./web
COPY scripts ./scripts
COPY test ./test
COPY config ./config
RUN npm test
RUN touch /tmp/tests-passed

FROM node:24-bookworm-slim

# gh (Debian's package): PR-mode coordinators (BULLPEN-61) open pull requests and turn on auto-merge with it.
# chromium (BULLPEN-90): headless before and after screenshots of a live page for Kevin, run as coordshot in a fresh
# profile, its requests held to that page's origin by a per-shot proxy (directive #27).
RUN apt-get update \
 && apt-get install -y --no-install-recommends git python3 ca-certificates tini gh chromium fonts-dejavu-core \
 && apt-get clean

RUN npm i -g @anthropic-ai/claude-code@2.1.332

# uv runs the tests of Python projects with dependencies (the Python projects). Only uv's own version is pinned
# here (by tag, like claude-code); at test time it fetches the Python version and dependencies each project
# asks for (its own lock file) into the coordinator's home, so that part of the gate is the project's to pin.
COPY --from=ghcr.io/astral-sh/uv:0.11.2 /uv /uvx /usr/local/bin/

# Coordinators run as this unprivileged user (Ruling R16); the Bullpen main process stays root
# so it can keep the DB, Leon's sessions and the secret-id file root-only. No Docker socket.
RUN groupadd -g 1001 coord \
 && useradd -u 1001 -g 1001 -M -d /nonexistent -s /usr/sbin/nologin coord
# BULLPEN-62: denied_paths (guarded) coordinators run as their own user and group, sharing neither with coord:
# own clone (${data}/guarded-repos), run dir, memory areas and kill-all. Without it guarded runs are refused.
RUN groupadd -g 1002 coordg \
 && useradd -u 1002 -g 1002 -M -d /nonexistent -s /usr/sbin/nologin coordg

# Prototype coordinators (they read the web and start by themselves) get their own user too: own clones
# (${data}/proto-repos), run dir, memory areas and kill-all. Without it prototype runs are refused.
RUN groupadd -g 1003 coordp \
 && useradd -u 1003 -g 1003 -M -d /nonexistent -s /usr/sbin/nologin coordp

# Directive #27: the live check's headless browser runs as its own user. Chromium's sandbox cannot start in this
# container (no user namespaces, no CAP_SYS_ADMIN), so this uid, shared with no coordinator, is its sandbox.
# Without it no screenshot is taken; the browser never runs as coord or as root.
RUN groupadd -g 1004 coordshot \
 && useradd -u 1004 -g 1004 -M -d /nonexistent -s /usr/sbin/nologin coordshot

# BULLPEN-94: the ready-made dependency snapshots are built as their own user (npm ci --ignore-scripts, no package
# code runs), shared with no coordinator, then handed to root read-only; each run copies one. Without it, none is used.
RUN groupadd -g 1005 coorddeps \
 && useradd -u 1005 -g 1005 -M -d /nonexistent -s /usr/sbin/nologin coorddeps

WORKDIR /app
COPY --from=test /tmp/tests-passed /tmp/tests-passed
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
VOLUME /data
EXPOSE 8410
# tini as PID 1 reaps orphaned coordinator subprocesses and forwards signals to node.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/main.js"]
