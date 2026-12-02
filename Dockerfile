FROM node:24-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git python3 ca-certificates tini \
 && apt-get clean

RUN npm i -g @anthropic-ai/claude-code@2.1.332

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY dist ./dist
COPY config ./config

# The base image's `node` user is uid/gid 1000:1000.
RUN mkdir -p /data && chown 1000:1000 /data
USER 1000:1000
ENV NODE_ENV=production
VOLUME /data
EXPOSE 8410
# tini as PID 1 reaps orphaned coordinator subprocesses and forwards signals to node.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/main.js"]
