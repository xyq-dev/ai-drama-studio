import type { NextConfig } from "next";
import { resolveApiUpstream } from "./src/lib/api-upstream";
import { loadWebPublicEnv } from "./src/lib/public-env";

loadWebPublicEnv();

const apiOrigin = resolveApiUpstream(process.env.NEXT_PUBLIC_API_BASE_URL);

const nextConfig: NextConfig = {
  reactStrictMode: true,
  allowedDevOrigins: ["127.0.0.1"],
  transpilePackages: ["@ai-drama/contracts", "@ai-drama/domain"],
  async headers() {
    return [{
      source: "/login",
      headers: [
        { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
        { key: "X-Frame-Options", value: "DENY" },
        { key: "Cache-Control", value: "no-store" },
      ],
    }, {
      source: "/admin/:path*",
      headers: [
        { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
        { key: "X-Frame-Options", value: "DENY" },
        { key: "Cache-Control", value: "no-store" },
      ],
    }];
  },
  async rewrites() {
    // Let explicit streaming route handlers run before the generic API proxy.
    // Array rewrites precede dynamic filesystem routes and clone/truncate video bodies at 10 MiB.
    return { fallback: [
      {
        source: "/api/v1/:path*",
        destination: `${apiOrigin}/api/v1/:path*`,
      },
    ] };
  },
};

export default nextConfig;
