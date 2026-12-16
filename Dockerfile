# The bundle is plain JavaScript, so it builds once on the build platform and
# every target image only copies it.
FROM --platform=$BUILDPLATFORM node:24-slim AS build
RUN corepack enable
WORKDIR /src
COPY . .
RUN pnpm install --frozen-lockfile && pnpm --filter @ratbox/cli build
RUN install -Dm755 apps/ratbox/dist/ratbox.mjs /out/lib/ratbox/ratbox.mjs \
  && mkdir -p /out/bin \
  && ln -s ../lib/ratbox/ratbox.mjs /out/bin/ratbox \
  && mkdir /state

FROM node:24-slim
COPY --from=build /out/ /usr/local/
# A named volume mounted here inherits this owner.
COPY --from=build --chown=node:node /state /home/node/ratbox
USER node
WORKDIR /home/node
ENTRYPOINT ["ratbox"]
CMD ["--help"]
