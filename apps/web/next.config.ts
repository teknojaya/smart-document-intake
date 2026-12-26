import type { NextConfig } from "next";

// The browser only ever talks to this origin (127.0.0.1:3100). /api/* is proxied
// to the Express API on 127.0.0.1:4100, so session cookies stay same-origin.
const API = process.env.SDI_API_URL ?? "http://127.0.0.1:4100";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${API}/api/:path*` }];
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "no-referrer" },
        ],
      },
    ];
  },
};

export default nextConfig;
