// WebSocket endpoint (/ws): authenticated, one user can have several open
// connections (tabs). Server pushes go to every connection of a user.
//
// Connect with the access token from /auth/login, either as
//   ws://host:8000/ws?token=<access_token>          (browsers can't set headers)
// or with the header  Authorization: Bearer <access_token>.
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { decodeAccessToken, getUserById, HttpError, toUserOut } from "./auth-helper.js";
import type { UserRow } from "./database.js";

export const WS_PATH = "/ws";
const MAX_MESSAGE_BYTES = 64 * 1024;
const HEARTBEAT_MS = 30_000;

/** Called for every JSON message a client sends. Its return value (if any) is sent back. */
export type ClientMessageHandler = (user: UserRow, message: unknown) => unknown | Promise<unknown>;

interface Client extends WebSocket {
  isAlive?: boolean;
}

const connections = new Map<number, Set<Client>>();

/** Send a JSON message to every open connection of a user. Returns how many got it. */
export function notifyUser(userId: number, message: unknown): number {
  const sockets = connections.get(userId);
  if (!sockets) return 0;
  const payload = JSON.stringify(message);
  let sent = 0;
  for (const ws of sockets) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(payload);
      sent++;
    }
  }
  return sent;
}

function send(ws: WebSocket, message: unknown): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

/** Authenticate the upgrade request; returns the user and token expiry, or throws HttpError. */
function authenticate(req: IncomingMessage): { user: UserRow; exp?: number } {
  const url = new URL(req.url ?? "/", "http://localhost");
  const [scheme, headerToken] = (req.headers.authorization ?? "").split(" ");
  const token = url.searchParams.get("token") ?? (scheme?.toLowerCase() === "bearer" ? headerToken : undefined);
  if (!token) throw new HttpError(401, "Not authenticated");

  const payload = decodeAccessToken(token);
  const userId = Number(payload.sub);
  const user = Number.isInteger(userId) ? getUserById(userId) : undefined;
  if (!user) throw new HttpError(401, "Could not validate credentials");
  return { user, exp: payload.exp };
}

function rejectUpgrade(socket: Duplex, status: number, detail: string): void {
  const body = JSON.stringify({ detail });
  const reason = status === 401 ? "Unauthorized" : status === 404 ? "Not Found" : "Bad Request";
  socket.write(
    `HTTP/1.1 ${status} ${reason}\r\nContent-Type: application/json\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
  );
  socket.destroy();
}

export function attachWebSocketServer(server: Server, onMessage: ClientMessageHandler): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });

  server.on("upgrade", (req, socket, head) => {
    const { pathname } = new URL(req.url ?? "/", "http://localhost");
    if (pathname !== WS_PATH) return rejectUpgrade(socket, 404, "Not found");

    let auth: { user: UserRow; exp?: number };
    try {
      auth = authenticate(req);
    } catch (err) {
      const detail = err instanceof HttpError ? String(err.detail) : "Could not validate credentials";
      console.warn(`[ws] Rejected connection: ${detail}`);
      return rejectUpgrade(socket, 401, detail);
    }
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, auth.user, auth.exp));
  });

  function onConnection(ws: Client, user: UserRow, exp?: number): void {
    ws.isAlive = true;
    let sockets = connections.get(user.id);
    if (!sockets) connections.set(user.id, (sockets = new Set()));
    sockets.add(ws);
    console.log(`[ws] user=${user.id} connected (${sockets.size} connection(s))`);

    // Close the socket when the access token expires; the client reconnects with a fresh one.
    const expiryTimer =
      exp !== undefined
        ? setTimeout(() => ws.close(4001, "Token expired"), Math.max(exp * 1000 - Date.now(), 0))
        : undefined;

    ws.on("pong", () => (ws.isAlive = true));

    ws.on("message", async (raw, isBinary) => {
      if (isBinary) return send(ws, { type: "error", detail: "Send JSON text messages" });
      let message: unknown;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return send(ws, { type: "error", detail: "Invalid JSON" });
      }
      try {
        const reply = await onMessage(user, message);
        if (reply !== undefined && reply !== null) send(ws, reply);
      } catch (err) {
        const detail = err instanceof HttpError ? err.detail : "Internal error";
        if (!(err instanceof HttpError)) console.error(`[ws] user=${user.id} error handling message:`, err);
        const clientId = (message as { client_id?: unknown } | null)?.client_id;
        send(ws, { type: "error", detail, ...(clientId !== undefined ? { client_id: clientId } : {}) });
      }
    });

    ws.on("close", (code) => {
      clearTimeout(expiryTimer);
      sockets!.delete(ws);
      if (sockets!.size === 0) connections.delete(user.id);
      console.log(`[ws] user=${user.id} disconnected (code ${code})`);
    });

    ws.on("error", (err) => console.error(`[ws] user=${user.id} socket error: ${err.message}`));

    send(ws, { type: "connected", user: toUserOut(user) });
  }

  // Drop connections that stopped answering pings (e.g. a laptop went to sleep).
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients as Set<Client>) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, HEARTBEAT_MS);
  wss.on("close", () => clearInterval(heartbeat));

  console.log(`[ws] WebSocket endpoint ready at ${WS_PATH}`);
  return wss;
}
