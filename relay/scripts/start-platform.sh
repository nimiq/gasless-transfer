#!/bin/sh
# Entrypoint of docker/relay.platform.Dockerfile, for hosting platforms that pass the key as the variable
# RELAY_PRIVATE_KEY and mount the persistent volume as root (relay/README.md, "Hosting platforms").
set -eu

# The database must outlive the container: without a volume at /data a restart would lose the relay's requests and
# transaction nonces. Only a real mount point counts, not a directory of the image.
if [ -L /data ] || [ ! -d /data ] || ! mountpoint -q /data; then
    echo 'start-platform: mount the persistent volume at /data' >&2
    exit 1
fi
# No core dumps: a dump of the relay would contain its key. This sets the soft and the hard limit, before the
# switch to uid 1000; the relay (no capabilities) cannot raise it again.
ulimit -c 0
# Started as root (the platform mounts the volume as root): only initialize the mount point as root; the relay itself
# always runs as uid/gid 1000 with no capabilities.
if [ "$(id -u)" = 0 ]; then
    chown 1000:1000 /data
    chmod 0700 /data
    exec setpriv --reuid=1000 --regid=1000 --clear-groups --bounding-set=-all --inh-caps=-all --ambient-caps=-all --no-new-privs node /app/scripts/start-platform.mjs
fi
exec setpriv --no-new-privs node /app/scripts/start-platform.mjs
