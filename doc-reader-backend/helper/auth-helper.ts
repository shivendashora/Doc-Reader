// Auth helpers: password hashing, JWT tokens, sign-up / login logic and the
// OAuth2 bearer-token middleware.
import "dotenv/config";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import jwt, { type JwtPayload } from "jsonwebtoken";
import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { db, type UserRow } from "./database.js";

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
let SECRET_KEY = process.env.SECRET_KEY ?? "";
if (!SECRET_KEY) {
  // Dev fallback: tokens stop working whenever the server restarts.
  SECRET_KEY = crypto.randomBytes(48).toString("base64url");
  console.warn("SECRET_KEY is not set; using a random key for this run only.");
}
const ALGORITHM = (process.env.JWT_ALGORITHM ?? "HS256") as jwt.Algorithm;
export const ACCESS_TOKEN_EXPIRE_MINUTES = Number(process.env.ACCESS_TOKEN_EXPIRE_MINUTES ?? 60);
const BCRYPT_ROUNDS = 12;

// ---------------------------------------------------------------------------
// Errors (JSON body: {"detail": ...})
// ---------------------------------------------------------------------------
export class HttpError extends Error {
  constructor(
    public status: number,
    public detail: unknown,
    public headers: Record<string, string> = {},
  ) {
    super(typeof detail === "string" ? detail : "HTTP error");
  }
}

function credentialsError(detail = "Could not validate credentials"): HttpError {
  return new HttpError(401, detail, { "WWW-Authenticate": "Bearer" });
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------
export const userCreateSchema = z.object({
  email: z.email().max(255),
  // bcrypt only uses the first 72 bytes of a password, so cap the length.
  password: z
    .string()
    .min(8)
    .refine((v) => Buffer.byteLength(v, "utf8") <= 72, "Password must be at most 72 bytes"),
  full_name: z.string().max(255).nullish(),
});
export type UserCreate = z.infer<typeof userCreateSchema>;

// OAuth2 password flow: email goes in "username" (form-encoded, standard
// OAuth2 password grant). JSON bodies are accepted too.
export const loginFormSchema = z.object({
  grant_type: z.literal("password").optional(),
  username: z.string().min(1),
  password: z.string().min(1),
  scope: z.string().optional(),
});

export interface UserOut {
  id: number;
  email: string;
  full_name: string | null;
  created_at: string;
}

export interface Token {
  access_token: string;
  token_type: "bearer";
  expires_in: number; // seconds
}

/** SQLite CURRENT_TIMESTAMP is UTC "YYYY-MM-DD HH:MM:SS"; return ISO-8601. */
export function toIsoUtc(sqliteTimestamp: string): string {
  const d = new Date(sqliteTimestamp.replace(" ", "T") + (/[zZ+]/.test(sqliteTimestamp) ? "" : "Z"));
  return isNaN(d.getTime()) ? sqliteTimestamp : d.toISOString();
}

export function toUserOut(user: UserRow): UserOut {
  return {
    id: user.id,
    email: user.email,
    full_name: user.full_name,
    created_at: toIsoUtc(user.created_at),
  };
}

// ---------------------------------------------------------------------------
// Passwords
// ---------------------------------------------------------------------------
export function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}

export async function verifyPassword(plain: string, hashed: string): Promise<boolean> {
  try {
    return await bcrypt.compare(plain, hashed);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------
export function createAccessToken(
  subject: string | number,
  expiresInMinutes = ACCESS_TOKEN_EXPIRE_MINUTES,
  extraClaims: Record<string, unknown> = {},
): string {
  return jwt.sign({ ...extraClaims, type: "access" }, SECRET_KEY, {
    algorithm: ALGORITHM,
    subject: String(subject),
    expiresIn: expiresInMinutes * 60,
  });
}

/** Return the token payload, or throw 401 if it is invalid or expired. */
export function decodeAccessToken(token: string): JwtPayload {
  let payload: string | JwtPayload;
  try {
    payload = jwt.verify(token, SECRET_KEY, { algorithms: [ALGORITHM] });
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) throw credentialsError("Token has expired");
    throw credentialsError();
  }
  if (typeof payload === "string" || payload.type !== "access" || !payload.sub) {
    throw credentialsError();
  }
  return payload;
}

export function buildTokenResponse(user: UserRow): Token {
  return {
    access_token: createAccessToken(user.id, undefined, { email: user.email }),
    token_type: "bearer",
    expires_in: ACCESS_TOKEN_EXPIRE_MINUTES * 60,
  };
}

// ---------------------------------------------------------------------------
// Users: sign-up / login
// ---------------------------------------------------------------------------
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function getUserByEmail(email: string): UserRow | undefined {
  return db.prepare("SELECT * FROM users WHERE email = ?").get(normalizeEmail(email)) as UserRow | undefined;
}

export function getUserById(id: number): UserRow | undefined {
  return db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow | undefined;
}

/** Sign-up helper. Throws 409 if the email is already registered. */
export async function createUser(data: UserCreate): Promise<UserRow> {
  const email = normalizeEmail(data.email);
  if (getUserByEmail(email)) throw new HttpError(409, "Email is already registered");

  const hashed = await hashPassword(data.password);
  try {
    const result = db
      .prepare("INSERT INTO users (email, full_name, hashed_password) VALUES (?, ?, ?)")
      .run(email, data.full_name ?? null, hashed);
    return getUserById(Number(result.lastInsertRowid))!;
  } catch (err) {
    // Two sign-ups racing for the same email.
    if ((err as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE") {
      throw new HttpError(409, "Email is already registered");
    }
    throw err;
  }
}

const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString("hex"), BCRYPT_ROUNDS);

/** Login helper. Returns the user if the credentials are valid, else null. */
export async function authenticateUser(email: string, password: string): Promise<UserRow | null> {
  const user = getUserByEmail(email);
  if (!user) {
    // Hash anyway so response time doesn't reveal whether the email exists.
    await verifyPassword(password, DUMMY_HASH);
    return null;
  }
  return (await verifyPassword(password, user.hashed_password)) ? user : null;
}

// ---------------------------------------------------------------------------
// Middleware: protects routes with an OAuth2 bearer token
// ---------------------------------------------------------------------------
declare global {
  namespace Express {
    interface Request {
      user?: UserRow;
    }
  }
}

export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  const header = req.headers.authorization ?? "";
  const [scheme, token] = header.split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !token) {
    throw credentialsError("Not authenticated");
  }
  const payload = decodeAccessToken(token);
  const userId = Number(payload.sub);
  const user = Number.isInteger(userId) ? getUserById(userId) : undefined;
  if (!user) throw credentialsError();
  req.user = user;
  next();
}
