import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  cacheComponents: true,
  partialPrefetching: true,
  // WP-3.1: rules/ is read with fs at request time (src/lib/rules). Vercel's
  // file tracing cannot see a computed-path read, so bundle the rule files
  // into every function explicitly — the fail-closed loader would otherwise
  // refuse ALL planning in production with ENOENT.
  outputFileTracingIncludes: { "*": ["./rules/**"] },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
