# Glade in one container: the server and the gateway, with the Docker provider, running leaves as
# containers on the host's Docker engine (its socket mounted at /var/run/docker.sock). Build from the
# repository root:
#   docker build -f docker/Dockerfile -t glade .
# install.sh and docker/compose.yaml run it next to Postgres.

FROM --platform=$BUILDPLATFORM golang:1.27.4-alpine AS agent
ARG VERSION=dev
WORKDIR /src/agent
COPY agent/go.mod agent/go.sum ./
RUN go mod download
COPY agent/build.sh ./
COPY agent/src src
RUN VERSION="$VERSION" sh build.sh

FROM node:26-alpine

ARG REX_CHANNEL=stable

RUN apk add -q --no-cache tini su-exec openssh-keygen curl docker-cli docker-cli-buildx

RUN curl -fsSL https://pkgs.superlogical.com/rex/install.sh -o /tmp/rex-install.sh \
 && sh /tmp/rex-install.sh --channel "$REX_CHANNEL" \
 && rm /tmp/rex-install.sh \
 && rex version | head -1

RUN npm install -g -q pnpm@12.26.0 \
 && adduser -D -u 1001 -s /bin/sh glade

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
COPY apps/gateway/package.json apps/gateway/
COPY packages/config/package.json packages/config/
COPY packages/core/package.json packages/core/
COPY packages/log/package.json packages/log/
COPY packages/protocol/package.json packages/protocol/
COPY packages/providers/package.json packages/providers/
COPY examples/extensions/welcome/package.json examples/extensions/welcome/
COPY examples/provider-docker/package.json examples/provider-docker/
COPY tests/package.json tests/
RUN pnpm install --frozen-lockfile --prod --ignore-scripts \
      --filter glade \
      --filter "@glade/server..." \
      --filter "@glade/gateway..." \
      --filter "@glade/example-provider-docker..."

COPY apps/server/src apps/server/src
COPY apps/server/migrations apps/server/migrations
COPY apps/gateway/src apps/gateway/src
COPY packages/config/src packages/config/src
COPY packages/core/src packages/core/src
COPY packages/log/src packages/log/src
COPY packages/protocol/src packages/protocol/src
COPY packages/providers/src packages/providers/src
COPY examples/provider-docker/index.ts examples/provider-docker/
COPY docker/glade.config.ts docker/run.ts docker/
COPY docker/start.sh /usr/local/bin/glade-start
COPY --from=agent /src/agent/dist /opt/glade/agent
RUN chmod 755 /usr/local/bin/glade-start

ENV GLADE_CONFIG=/app/docker/glade.config.ts \
    GLADE_AGENT_DIST=/opt/glade/agent \
    LOG_FORMAT=json \
    NODE_ENV=production
VOLUME /data
EXPOSE 2222 8723
ENTRYPOINT ["/sbin/tini", "-s", "--", "/usr/local/bin/glade-start"]
