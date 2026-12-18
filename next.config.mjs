/** @type {import('next').NextConfig} */
const nextConfig = {
  // Bundle the demo CSVs with the API routes so "Load demo data" works deployed.
  outputFileTracingIncludes: {
    "/api/**": ["./data/demo/**"],
  },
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
};

export default nextConfig;
