import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  async headers() {
    // Allow multiple origins: MailMind frontend and CRM domains
    const crmOrigins = process.env.CRM_ORIGIN_URLS
      ? process.env.CRM_ORIGIN_URLS.split(",").map((url) => url.trim())
      : ["http://localhost:3000"];

    const allowedOrigins = [...crmOrigins].filter(Boolean);

    return [
      {
        // Apply CORS headers to all API routes
        source: "/api/:path*",
        headers: [
          {
            key: "Access-Control-Allow-Origin",
            value: allowedOrigins.join(", "),
          },
          {
            key: "Access-Control-Allow-Methods",
            value: "GET, POST, PUT, DELETE, OPTIONS",
          },
          {
            key: "Access-Control-Allow-Headers",
            value: "Content-Type, Authorization, X-API-Key, Cookie",
          },
          {
            key: "Access-Control-Allow-Credentials",
            value: "true",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
