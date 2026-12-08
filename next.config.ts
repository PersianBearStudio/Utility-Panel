import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // Pin output tracing to THIS project root. Without it, a build run from a
  // nested checkout (a copy inside another workspace, e.g. a release folder)
  // mis-detects the workspace root via the parent lockfile and produces
  // standalone/<nested-path>/server.js instead of standalone/server.js.
  outputFileTracingRoot: __dirname,
  // A second dev instance (e.g. scripts/test/auth-api-test.mjs) cannot share
  // the default .next directory with the main dev server - it needs its own.
  ...(process.env.NEXT_DIST_DIR ? { distDir: process.env.NEXT_DIST_DIR } : {}),
  typescript: {
    ignoreBuildErrors: true,
  },
  reactStrictMode: false,
  // keep native/CJS-heavy packages out of the bundler - they must be require()d
  // at runtime from real node_modules (playwright resolves the browser registry,
  // archiver/cheerio keep their CJS internals intact)
  serverExternalPackages: ["playwright", "playwright-core", "archiver", "cheerio"],
};

export default nextConfig;
