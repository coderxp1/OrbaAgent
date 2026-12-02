import Image from "next/image";
import type { Metadata } from "next";
import {
  ArrowDownToLine,
  ArrowRight,
  FileSpreadsheet,
  FolderOpen,
  LayoutDashboard,
  MessageSquare,
} from "lucide-react";
import "./landing.css";

const desktopDownload =
  "https://github.com/coderxp1/OrbaAgent/releases/download/desktop-v1.0.0-preview.1/Orba-Desktop-Windows-x64.exe";

export const metadata: Metadata = {
  title: "Orba | AI for the work on your list",
  description:
    "Give Orba a brief, work through it in chat, and keep the files you create in Projects.",
  alternates: { canonical: "/" },
  openGraph: {
    title: "Orba | AI for the work on your list",
    description: "Start with an idea. Leave with a document, a deck, or a spreadsheet you can use.",
    images: [{ url: "/brand/og.png", width: 1200, height: 630, alt: "Orba" }],
  },
  twitter: { card: "summary_large_image", images: ["/brand/og.png"] },
};

const features = [
  {
    heading: "Get unstuck",
    description:
      "Ask a question, share a brief, or bring a rough draft. Keep the conversation going as the work takes shape.",
    Icon: MessageSquare,
  },
  {
    heading: "Make something you can use",
    description:
      "Turn a brief into a Word document, put numbers in an Excel workbook, or get a deck ready for your next meeting.",
    Icon: FileSpreadsheet,
  },
  {
    heading: "Find your work again",
    description:
      "Open Projects to find saved files. Download a copy when you want to share it or keep working elsewhere.",
    Icon: FolderOpen,
  },
];

function DownloadButton() {
  return (
    <a className="landing-button primary" href={desktopDownload}>
      <ArrowDownToLine size={17} aria-hidden="true" />
      Download for Windows
    </a>
  );
}

function OrbaLogo() {
  return <Image src="/brand/orba-logo.webp" width={86} height={30} alt="Orba" />;
}

export default function LandingPage() {
  return (
    <div className="orba-landing">
      <a className="landing-skip" href="#main">
        Skip to content
      </a>
      <header className="landing-header">
        <div className="landing-wrap header-row">
          <a className="landing-logo" href="/" aria-label="Orba home">
            <OrbaLogo />
          </a>
          <nav aria-label="Main navigation">
            <a href="#product">Product</a>
            <a href="/pricing">Pricing</a>
          </nav>
          <div className="header-actions">
            <a className="signin-link" href="/login">
              Sign in
            </a>
            <DownloadButton />
          </div>
        </div>
      </header>

      <main id="main">
        <section className="landing-hero landing-wrap">
          <h1>
            AI teammates
            <br />
            that get work done.
          </h1>
          <p>
            Give Orba a task you want off your list. Work through it in chat, get a file you can
            use, and find it again in Projects.
          </p>
          <div className="landing-actions">
            <DownloadButton />
            <a className="landing-button secondary" href="/app">
              Open web workspace <ArrowRight size={16} aria-hidden="true" />
            </a>
          </div>
          <p className="platform-note">Windows x64 desktop preview</p>
        </section>

        <section className="landing-wrap" aria-label="Example Orba conversation">
          <div className="workspace-frame">
            <aside className="workspace-sidebar">
              <div className="window-lights" aria-hidden="true">
                <i />
                <i />
                <i />
              </div>
              <p>
                <LayoutDashboard size={17} /> Workspace
              </p>
              <p>
                <FolderOpen size={17} /> Projects
              </p>
              <p className="workspace-current">
                <MessageSquare size={17} /> Weekly update
              </p>
            </aside>
            <div className="workspace-main">
              <div className="workspace-top">
                <Image src="/brand/orba-mark-32.png" width={25} height={25} alt="" />
                <span>Orba</span>
                <span className="workspace-caption">Example conversation</span>
              </div>
              <div className="workspace-chat">
                <div className="chat-question">
                  Can you turn my notes into a deck for Friday’s team meeting?
                </div>
                <div className="chat-answer">
                  I put the decisions, open questions, and next steps into a short deck you can
                  edit.
                </div>
                <div className="workspace-file">
                  <FileSpreadsheet size={22} aria-hidden="true" />
                  <div>
                    <strong>Friday team update.pptx</strong>
                    <small>PowerPoint presentation</small>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        <section className="landing-wrap landing-product" id="product">
          <div className="product-intro">
            <h2>Start with what’s on your list.</h2>
            <p>
              Use Orba in your browser or on Windows. Bring the work you already have, whether it’s
              a few notes or a spreadsheet that needs sorting out.
            </p>
          </div>
          <div className="landing-features">
            {features.map(({ heading, description, Icon }) => (
              <article key={heading}>
                <Icon size={24} aria-hidden="true" />
                <h3>{heading}</h3>
                <p>{description}</p>
              </article>
            ))}
          </div>
        </section>

        <section className="landing-wrap landing-close">
          <Image src="/brand/orba-mark-180.png" width={58} height={58} alt="" />
          <h2>What would you hand off first?</h2>
          <p>Download Orba for Windows or open the workspace in your browser.</p>
          <div className="landing-actions">
            <DownloadButton />
            <a className="landing-button secondary" href="/app">
              Open web workspace <ArrowRight size={16} aria-hidden="true" />
            </a>
          </div>
        </section>
      </main>

      <footer className="landing-footer">
        <div className="landing-wrap footer-row">
          <a className="landing-logo" href="/" aria-label="Orba home">
            <OrbaLogo />
          </a>
          <nav aria-label="Footer navigation">
            <a href="#product">Product</a>
            <a href="/pricing">Pricing</a>
            <a href={desktopDownload}>Download</a>
            <a href="/login">Sign in</a>
          </nav>
        </div>
      </footer>
    </div>
  );
}
