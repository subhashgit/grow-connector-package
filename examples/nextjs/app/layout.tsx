import type { ReactNode } from "react";

export const metadata = {
  title: "GrowAImaster Next.js Example",
  description: "Minimal Next.js App Router site connected with @growaimaster/website-connector",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
