/**
 * Makes sure the services the pipeline depends on are running, starting them
 * with Docker when they are local and down:
 *
 *   Chroma -> this project's docker-compose.yml        (container doc-reader-chroma)
 *   Redis  -> ../doc-reader-backend/docker-compose.yml (container doc-reader-redis)
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createClient } from "redis";
import { config } from "./config.js";

const execFileAsync = promisify(execFile);

/** Project root (works from src/ with tsx and from dist/ after a build). */
export const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const backendComposeFile = path.resolve(
  process.env.BACKEND_COMPOSE_FILE ?? path.join(projectRoot, "../doc-reader-backend/docker-compose.yml"),
);

const STARTUP_TIMEOUT_MS = 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isLocal = (url: string) => ["localhost", "127.0.0.1", "::1", "[::1]"].includes(new URL(url).hostname);

async function waitFor(check: () => Promise<boolean>, timeoutMs = STARTUP_TIMEOUT_MS): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(1000);
  }
  return false;
}

async function dockerCompose(args: string[], cwd: string): Promise<void> {
  try {
    await execFileAsync("docker", ["compose", ...args], { cwd, windowsHide: true });
  } catch (e) {
    const err = e as { code?: string; stderr?: string; message?: string };
    if (err.code === "ENOENT") throw new Error("Docker is not installed or not on PATH.");
    const detail = (err.stderr || err.message || "").trim();
    const hint = /daemon|pipe|connect/i.test(detail) ? " Is Docker Desktop running?" : "";
    throw new Error(`docker compose ${args.join(" ")} failed.${hint}\n${detail}`);
  }
}

// ---------------------------------------------------------------------------
// Chroma
// ---------------------------------------------------------------------------
export async function isChromaUp(): Promise<boolean> {
  try {
    const res = await fetch(new URL("/api/v2/heartbeat", config.chromaUrl), { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

export async function ensureChroma(): Promise<void> {
  if (await isChromaUp()) {
    console.log(`Chroma is already running at ${config.chromaUrl}`);
    return;
  }
  // Remote (e.g. another container in docker compose): it may still be starting, so wait.
  if (!isLocal(config.chromaUrl)) {
    console.log(`Waiting for Chroma at ${config.chromaUrl}...`);
    if (await waitFor(isChromaUp)) return;
    throw new Error(`Chroma at ${config.chromaUrl} is not reachable.`);
  }

  console.log("Chroma is not running; starting it with docker compose...");
  await dockerCompose(["up", "-d", "chroma"], projectRoot);
  if (!(await waitFor(isChromaUp))) {
    throw new Error(`Chroma did not become ready at ${config.chromaUrl} within ${STARTUP_TIMEOUT_MS / 1000}s.`);
  }
  console.log(`Chroma started at ${config.chromaUrl}`);
}

// ---------------------------------------------------------------------------
// Redis
// ---------------------------------------------------------------------------
export async function isRedisUp(): Promise<boolean> {
  const client = createClient({ url: config.redisUrl, socket: { connectTimeout: 2000, reconnectStrategy: false } });
  client.on("error", () => {}); // reported by the return value instead
  try {
    await client.connect();
    await client.ping();
    return true;
  } catch {
    return false;
  } finally {
    if (client.isOpen) client.destroy();
  }
}

export async function ensureRedis(): Promise<void> {
  if (await isRedisUp()) {
    console.log(`Redis is already running at ${config.redisUrl}`);
    return;
  }
  if (!isLocal(config.redisUrl)) {
    console.log(`Waiting for Redis at ${config.redisUrl}...`);
    if (await waitFor(isRedisUp)) return;
    throw new Error(`Redis at ${config.redisUrl} is not reachable.`);
  }
  if (!existsSync(backendComposeFile)) {
    throw new Error(`Redis is not running and ${backendComposeFile} was not found to start it.`);
  }

  console.log(`Redis is not running; starting it with ${backendComposeFile}...`);
  await dockerCompose(["-f", backendComposeFile, "up", "-d", "redis"], path.dirname(backendComposeFile));
  if (!(await waitFor(isRedisUp))) {
    throw new Error(`Redis did not become ready at ${config.redisUrl} within ${STARTUP_TIMEOUT_MS / 1000}s.`);
  }
  console.log(`Redis started at ${config.redisUrl}`);
}
