import type { Metadata } from "next";
import "./globals.css";
import "./token.css";
import Providers from "./providers";

export const metadata: Metadata = {
	title: "LocalBridge MCP Gateway",
	description: "A serverless MCP gateway hosted on Vercel.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body><Providers>{children}</Providers></body>
    </html>
  );
}
