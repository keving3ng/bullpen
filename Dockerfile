FROM node:24-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git python3 ca-certificates tini \
 && apt-get clean

RUN npm i -g @anthropic-ai/claude-code@2.1.332

# Coordinators run as this unprivileged user (Ruling R16); the Bullpen main process stays root
# so it can keep the DB, Leon's sessions and the secret-id file root-only. No Docker socket.
RUN groupadd -g 1001 coord \
 && useradd -u 1001 -g 1001 -M -d /data/coord-home -s /usr/sbin/nologin coord

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY dist ./dist
COPY config ./config

RUN mkdir -p /data && chmod 0711 /data
ENV NODE_ENV=production
ENV BULLPEN_COORD_UID=1001 BULLPEN_COORD_GID=1001
VOLUME /data
EXPOSE 8410
# tini as PID 1 reaps orphaned coordinator subprocesses and forwards signals to node.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/main.js"]
