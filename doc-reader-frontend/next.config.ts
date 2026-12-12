import type { NextConfig } from "next";

// The backend (doc-reader-backend) has no CORS headers, so REST calls go
// through this proxy: /api/auth/login -> http://localhost:8000/auth/login.
// The WebSocket connects to the backend directly (see NEXT_PUBLIC_WS_URL).
const BACKEND_URL = process.env.BACKEND_URL ?? "http://localhost:8000";

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  // The Docker image skips the type check (SKIP_TYPECHECK=1): it doubles the build's
  // memory use. Types are checked in development with `npx tsc --noEmit`.
  typescript: { ignoreBuildErrors: process.env.SKIP_TYPECHECK === "1" },
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${BACKEND_URL}/:path*` }];
  },
};

export default nextConfig;
