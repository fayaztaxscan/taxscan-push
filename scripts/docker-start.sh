#!/bin/sh
# Container start (Dockerfile CMD). Same two steps `npm start` ran, minus the wrappers:
#
#   npm start  =  npm -> sh -> prisma migrate deploy && node dist/index.js     (SIGTERM stopped at npm / sh, never reached node)
#   this file  =  sh   -> prisma migrate deploy, then `exec node dist/index.js` (the shell is REPLACED by node)
#
# After `exec` node is the container's main process (PID 1), so Railway's SIGTERM at the end of a release reaches the
# graceful-shutdown handler in src/index.ts (brief 2026-12-10-graceful-shutdown). Do not drop the `exec`, and do not run node as a
# child of another shell: nothing would forward the signal.
set -e
./node_modules/.bin/prisma migrate deploy
exec node dist/index.js
