# Document pipeline: loads, chunks and embeds uploads; answers questions with the LLM.
# Runs the TypeScript directly with tsx (no compile step; see the backend Dockerfile).
FROM node:22-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
ENV NODE_ENV=production
CMD ["./node_modules/.bin/tsx", "src/main.ts"]
