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
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${BACKEND_URL}/:path*` }];
  },
};

export default nextConfig;
