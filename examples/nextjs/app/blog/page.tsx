import Link from "next/link";
import { getConnectorStore } from "../../lib/connector.mjs";

export const dynamic = "force-dynamic";

export default function BlogIndexPage() {
  const articles = getConnectorStore().listPublicArticles();
  return (
    <main style={{ maxWidth: 760, margin: "2rem auto", fontFamily: "system-ui, sans-serif", padding: "0 1rem" }}>
      <h1>Next.js Connector Blog</h1>
      <ul>
        {articles.map((a) => (
          <li key={a.customerArticleId}>
            <Link href={`/blog/${encodeURIComponent(a.slug)}`}>{a.title}</Link>
          </li>
        ))}
      </ul>
    </main>
  );
}
