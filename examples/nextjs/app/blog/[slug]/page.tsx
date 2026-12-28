import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getConnectorStore } from "../../../lib/connector.mjs";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const article = getConnectorStore().getPublicArticleBySlug(slug);
  if (!article) return { title: "Article Not Found" };
  return {
    title: article.seoTitle || article.title,
    description: article.seoDescription || article.excerpt,
    alternates: article.canonicalUrl ? { canonical: article.canonicalUrl } : undefined,
  };
}

export default async function BlogArticlePage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const article = getConnectorStore().getPublicArticleBySlug(slug);
  if (!article) notFound();
  return (
    <main style={{ maxWidth: 760, margin: "2rem auto", fontFamily: "system-ui, sans-serif", padding: "0 1rem" }}>
      <article>
        <h1>{article.title}</h1>
        <p>{article.excerpt}</p>
        {article.featuredImageUrl && (
          <img
            src={article.featuredImageUrl}
            alt={article.featuredImageAltText || article.title}
            style={{ maxWidth: "100%", height: "auto", borderRadius: 12 }}
          />
        )}
        <div dangerouslySetInnerHTML={{ __html: article.contentHtml }} />
      </article>
    </main>
  );
}
