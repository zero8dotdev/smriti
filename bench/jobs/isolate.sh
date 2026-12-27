#!/bin/sh
# isolate.sh <own folder> <hidden folder>... -- <command...>
# Runs a command where the hidden folders look empty, except for its own folder.
# The covers exist only for this command and are gone when it ends.
set -e
if [ -z "$ISOLATED" ]; then
  export ISOLATED=1
  exec unshare --mount --propagation private sh "$0" "$@"
fi
unset ISOLATED
own=$1
shift
mkdir -p /mnt/bench-own
mount --bind "$own" /mnt/bench-own
while [ "$1" != "--" ]; do
  if [ -d "$1" ]; then mount -t tmpfs none "$1"; fi
  shift
done
shift
mkdir -p "$own"
mount --bind /mnt/bench-own "$own"
cd "$own"
exec "$@"
