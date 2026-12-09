# The relay image for hosting platforms that build from the repository with a builder that does not support
# RUN --network=none, pass the key as the variable RELAY_PRIVATE_KEY and mount the persistent volume at /data
# (relay/README.md, "Hosting platforms"). It uses the same pinned base images, dependencies and native source build
# as relay.Dockerfile, whose build steps have no network access; here they do. It adds the deployment records and the
# start adapter scripts/start-platform.sh. Keep both FROM lines identical to relay.Dockerfile's (docs/supply-chain.md).

# The full node image has python3, make, g++ and CA certificates for node-gyp: no apt-get runs.
FROM node:24.22.2-bookworm@sha256:e7add2a490bb17d97b485b8641bd88455fff7839ade0f5eba493c3508124d413 AS build
ARG PNPM_VERSION=10.34.5
# The registry's dist.integrity of pnpm-${PNPM_VERSION}.tgz, in hex; change it together with the version.
ARG PNPM_SHA512=a4ee05f2f73658255bd6a89859c065a45c28a57daefae2c893a168ee2b73168c37b91e83e57ea67654ad03f03031746430e8bce38e362e042605fb8abc80192e
RUN command -v python3 && command -v make && command -v g++ && test -s /etc/ssl/certs/ca-certificates.crt \
 && node -p process.version > /node-version \
 && npm pack --silent --ignore-scripts --pack-destination /tmp "pnpm@${PNPM_VERSION}" \
 && echo "${PNPM_SHA512}  /tmp/pnpm-${PNPM_VERSION}.tgz" | sha512sum -c - \
 && npm install -g --ignore-scripts "/tmp/pnpm-${PNPM_VERSION}.tgz" \
 && rm "/tmp/pnpm-${PNPM_VERSION}.tgz" \
 && npm cache clean --force
RUN mkdir -p /opt/node-headers/include \
 && cp -a /usr/local/include/node /opt/node-headers/include/node \
 && sed -i -e '/^    AddCleanupHook();$/d' -e '/^    RemoveCleanupHook();$/d' /opt/node-headers/include/node/node_object_wrap.h \
 && ! grep -qE '^ +(Add|Remove)CleanupHook\(\);' /opt/node-headers/include/node/node_object_wrap.h
ENV CI=1 \
    npm_config_build_from_source=true \
    npm_config_nodedir=/opt/node-headers
WORKDIR /build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY sdk/package.json sdk/
COPY relay/package.json relay/
RUN pnpm install --frozen-lockfile --ignore-scripts --filter "@nimiq/gasless-relay..."
RUN pnpm --recursive rebuild --pending \
 && B="$(echo node_modules/.pnpm/better-sqlite3@*/node_modules/better-sqlite3)" \
 && grep -q '"build_from_source": "true"' "$B/build/config.gypi" \
 && test -f "$B/build/Release/obj.target/better_sqlite3/src/better_sqlite3.o" \
 && sha256sum "$B/build/Release/better_sqlite3.node"
COPY relay/test/image/sqliteGcStress.cjs relay/test/image/closureOrphans.mjs relay/test/image/lockedClosure.mjs /build/
COPY sdk/README.md sdk/tsconfig.json sdk/tsup.config.ts sdk/
COPY sdk/src sdk/src
COPY relay/tsconfig.build.json relay/
COPY relay/src relay/src
COPY relay/config relay/config
RUN pnpm --filter @nimiq/gasless-sdk build \
 && pnpm --filter @nimiq/gasless-relay build
# As in relay.Dockerfile: the release-age policy applied when the lockfile was written, not in this re-resolution;
# lockedClosure.mjs fails the build if the closure holds any version that pnpm-lock.yaml does not.
RUN pnpm --filter @nimiq/gasless-relay deploy --config.minimum-release-age=0 --legacy --prod /out \
 && rm -f /out/README.md \
 && cmp node_modules/.pnpm/better-sqlite3@*/node_modules/better-sqlite3/build/Release/better_sqlite3.node \
        /out/node_modules/.pnpm/better-sqlite3@*/node_modules/better-sqlite3/build/Release/better_sqlite3.node \
 && BUILD="$(echo /out/node_modules/.pnpm/better-sqlite3@*/node_modules/better-sqlite3/build)" \
 && find "$BUILD" -mindepth 1 -maxdepth 1 ! -name Release ! -name config.gypi -exec rm -rf {} + \
 && find "$BUILD/Release" -mindepth 1 -maxdepth 1 ! -name better_sqlite3.node -exec rm -rf {} + \
 && rm -rf /out/node_modules/.pnpm/prebuild-install@* \
 && find /out/node_modules/.pnpm -path '*/node_modules/prebuild-install' -type l -delete \
 && rm -rf /out/node_modules/.pnpm/typescript@* \
 && find /out/node_modules/.pnpm -path '*/node_modules/typescript' -type l -delete \
 && node /build/closureOrphans.mjs /out --prune \
 && node /build/closureOrphans.mjs /out \
 && node /build/lockedClosure.mjs /out /build/pnpm-lock.yaml \
 && cd /out && node -e "require('better-sqlite3')(':memory:').close()" \
 && node --input-type=module -e "await import('/out/dist/index.js')" \
 && node /build/sqliteGcStress.cjs

FROM node:24.22.2-bookworm-slim@sha256:c86ecead9e55a5210ac1727de38a4ca840bf03dcaf34dc9749addbf383b1920c AS runtime
# better_sqlite3.node was compiled against the build stage's Node headers: both stages must run the same Node release.
COPY --from=build /node-version /tmp/build-node-version
RUN node -e "const b = require('node:fs').readFileSync('/tmp/build-node-version', 'utf8').trim(); if (b !== process.version) throw new Error('Node mismatch: build stage ' + b + ', runtime stage ' + process.version)" \
 && rm /tmp/build-node-version \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-v* \
        /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg \
 && find / -xdev -perm /6000 -type f -exec chmod a-s {} + \
 && rm -f /usr/bin/apt /usr/bin/apt-* /usr/bin/dpkg /usr/bin/dpkg-* /usr/sbin/dpkg-* \
 && chown -R root:root /home/node && chmod 0755 /home/node /run/lock /var/tmp \
 && install -d -o node -g node -m 0700 /data
COPY --from=build /out /app
COPY --chown=0:0 --chmod=644 relay/scripts/backup-state.mjs /app/scripts/backup-state.mjs
COPY --chown=0:0 --chmod=644 relay/scripts/start-platform.sh relay/scripts/start-platform.mjs /app/scripts/
COPY --chown=0:0 --chmod=644 contracts/deployments/137.json contracts/deployments/137-e932cae.json \
     contracts/deployments/80002.json /app/deployments/
# Normalize checkout modes and COPY-created directories for the non-root relay.
# Runtime files stay root-owned; only root may write, and directories are traversable.
RUN chmod -R u=rwX,go=rX /app
WORKDIR /app
ENV NODE_ENV=production \
    RELAY_PRIVATE_KEY_FILE=/run/secrets/relay_key \
    RELAY_DB_PATH=/data/relay.sqlite \
    RELAY_GAS_TABLE_FILE=/app/config/gasTable.json \
    RELAY_HOST=0.0.0.0 \
    RELAY_PORT=8080
USER node
# Validate runtime access as the actual relay user during every image build. start-platform.mjs needs process.execve
# to start the relay without the key in its environment; start-platform.sh needs mountpoint and setpriv.
RUN sh -n /app/scripts/start-platform.sh \
 && command -v mountpoint && command -v setpriv \
 && node --check /app/scripts/start-platform.mjs \
 && node -e "if (typeof process.execve !== 'function') throw new Error('process.execve is missing')" \
 && node --input-type=module -e "import { readFileSync } from 'node:fs'; for (const f of ['137.json', '137-e932cae.json', '80002.json']) JSON.parse(readFileSync('/app/deployments/' + f, 'utf8')); readFileSync('/app/scripts/backup-state.mjs'); await import('/app/dist/config.js');"
EXPOSE 8080
CMD ["sh", "/app/scripts/start-platform.sh"]
