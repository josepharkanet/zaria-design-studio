FROM node:20-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production

# build tools for better-sqlite3 (falls back to compile if no prebuilt binary)
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json* ./
RUN npm install --omit=dev && npm cache clean --force

COPY . .

# Stamp the image so the running build can be identified without guessing. BUILD_AT is
# written here, after COPY, so any source change busts the layer and the date moves with
# the code; an unchanged rebuild keeps the old stamp, which is the honest answer. Coolify
# can pass the commit as a build argument, and it shows up when it does.
ARG SOURCE_COMMIT=""
ENV SOURCE_COMMIT=$SOURCE_COMMIT
RUN date -u +%Y-%m-%dT%H:%M:%SZ > /app/BUILD_AT

# persist the SQLite DB on a mounted volume at /app/data
ENV DATA_DIR=/app/data
EXPOSE 3000
CMD ["node", "server.js"]
