/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  async rewrites() {
    return [
      { source: "/", destination: "/marketing/index.html" },
      { source: "/about", destination: "/marketing/about.html" },
      { source: "/privacy", destination: "/marketing/privacy.html" },
      { source: "/terms", destination: "/marketing/terms.html" },
    ];
  },
  transpilePackages: ["@orbaagent/shared"],
};

export default nextConfig;
