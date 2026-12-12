# Backend API (Express + SQLite + WebSocket)
# Runs the TypeScript directly with tsx: no compile step, so the image builds
# fast even when Docker has little memory. Type checking runs in development
# (npx tsc --noEmit).
FROM node:22-bookworm-slim
WORKDIR /app
# Toolchain in case better-sqlite3 has no prebuilt binary for this platform
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN npm ci
COPY tsconfig.json main.ts ./
COPY helper ./helper
ENV NODE_ENV=production
EXPOSE 8000
CMD ["./node_modules/.bin/tsx", "main.ts"]
