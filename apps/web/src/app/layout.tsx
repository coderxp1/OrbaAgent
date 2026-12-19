import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Orba: AI teammates that get work done",
  description:
    "Orba plans, writes code, executes shell commands, runs tests, and creates GitHub pull requests autonomously.",
  icons: { icon: "/brand/orba-mark-32.png", apple: "/brand/orba-mark-180.png" },
  metadataBase: new URL("https://orbaagent.dev"),
  keywords: [
    "Autonomous AI Agent",
    "Software Engineering Agent",
    "Code Generation",
    "Model Gateway",
    "GitHub Workflow",
    "DevOps Automation",
  ],
  openGraph: {
    title: "Orba: AI teammates that get work done",
    description:
      "Production-grade autonomous AI software engineering agent that plans, builds, tests, and deploys applications.",
    url: "https://orbaagent.dev",
    siteName: "Orba",
    images: [
      {
        url: "https://orbaagent.dev/marketing/assets/img/og.png",
        width: 1200,
        height: 630,
        alt: "Orba Autonomous Software Engineering Platform",
      },
    ],
    locale: "en_US",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: "Orba: AI teammates that get work done",
    description:
      "Production-grade autonomous AI software engineering agent that plans, builds, tests, and deploys applications.",
    images: ["https://orbaagent.dev/marketing/assets/img/og.png"],
  },
  robots: {
    index: true,
    follow: true,
  },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className="dark">
      <body className="bg-zinc-950 text-zinc-100 antialiased selection:bg-cyan-500/20 selection:text-cyan-300">
        {children}
      </body>
    </html>
  );
}
