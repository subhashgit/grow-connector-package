import Link from "next/link";

export default function HomePage() {
  return (
    <main style={{ maxWidth: 760, margin: "3rem auto", fontFamily: "system-ui, sans-serif", padding: "0 1rem" }}>
      <h1>GrowAImaster Next.js Example</h1>
      <p>Connected using the 1-line <code>@growaimaster/website-connector/next</code> App Router integration.</p>
      <p>
        <Link href="/blog">View Published Blog Posts →</Link>
      </p>
    </main>
  );
}
