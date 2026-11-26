#!/bin/sh
set -e
# Initialize or sync SQLite database schema on container startup
npx prisma db push --skip-generate
exec node dist/app.js
