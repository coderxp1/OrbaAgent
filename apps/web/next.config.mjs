/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  async redirects() {
    return [
      { source: "/login.html", destination: "/login", permanent: false },
      { source: "/signup.html", destination: "/register", permanent: false },
      { source: "/signup", destination: "/register", permanent: false },
      { source: "/forgot-password.html", destination: "/forgot-password", permanent: false },
      { source: "/reset-password.html", destination: "/reset-password", permanent: false },
      { source: "/auth-callback.html", destination: "/auth/callback", permanent: false },
      { source: "/account.html", destination: "/app", permanent: false },
    ];
  },
  async rewrites() {
    const pages = ["about", "privacy", "terms", "pricing", "download"];
    return {
      beforeFiles: [
        { source: "/", destination: "/marketing/index.html" },
        { source: "/index.html", destination: "/marketing/index.html" },
        ...pages.flatMap((page) => [
          { source: `/${page}`, destination: `/marketing/${page}.html` },
          { source: `/${page}.html`, destination: `/marketing/${page}.html` },
        ]),
        { source: "/robots.txt", destination: "/marketing/robots.txt" },
        { source: "/sitemap.xml", destination: "/marketing/sitemap.xml" },
      ],
    };
  },
  transpilePackages: ["@orbaagent/shared"],
};

export default nextConfig;
