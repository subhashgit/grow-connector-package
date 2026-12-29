<?php

declare(strict_types=1);

require_once __DIR__ . '/../vendor/autoload.php';

use GrowAImaster\WebsiteConnector\Adapters\LaravelEloquentAdapter;
use GrowAImaster\WebsiteConnector\ConnectorRouter;
use GrowAImaster\WebsiteConnector\HtmlSanitizer;

function escHtml(string $v): string
{
    return htmlspecialchars($v, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
}

function getLaravelRequestHeaders(): array
{
    $headers = [];
    foreach ($_SERVER as $key => $val) {
        if (!is_string($val)) {
            continue;
        }
        if (str_starts_with($key, 'HTTP_')) {
            $headers[strtolower(str_replace('_', '-', substr($key, 5)))] = $val;
        } elseif ($key === 'CONTENT_TYPE') {
            $headers['content-type'] = $val;
        } elseif ($key === 'CONTENT_LENGTH') {
            $headers['content-length'] = $val;
        }
    }
    return $headers;
}

$port = getenv('PORT') ?: '4103';
$siteUrl = rtrim(getenv('SITE_URL') ?: "http://127.0.0.1:{$port}", '/');
$dbPath = getenv('DB_PATH') ?: (__DIR__ . '/../.data/laravel-blog.sqlite');
$mediaDir = getenv('MEDIA_DIR') ?: (__DIR__ . '/../.data/uploads');
if (!is_dir(dirname($dbPath))) {
    mkdir(dirname($dbPath), 0775, true);
}
if (!is_dir($mediaDir)) {
    mkdir($mediaDir, 0775, true);
}

$pdo = new PDO("sqlite:{$dbPath}");
$pdo->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
$pdo->exec('
    CREATE TABLE IF NOT EXISTS blog_posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_article_id TEXT NOT NULL UNIQUE,
        external_article_id TEXT NOT NULL UNIQUE,
        slug TEXT NOT NULL,
        title TEXT NOT NULL,
        excerpt TEXT NOT NULL DEFAULT \'\',
        content_html TEXT NOT NULL,
        content_markdown TEXT NOT NULL DEFAULT \'\',
        seo_title TEXT NOT NULL DEFAULT \'\',
        seo_description TEXT NOT NULL DEFAULT \'\',
        canonical_url TEXT,
        featured_image_url TEXT,
        featured_image_alt_text TEXT,
        categories_json TEXT NOT NULL DEFAULT \'[]\',
        tags_json TEXT NOT NULL DEFAULT \'[]\',
        status TEXT NOT NULL DEFAULT \'draft\',
        published_url TEXT,
        published_at TEXT,
        scheduled_for TEXT,
        language TEXT NOT NULL DEFAULT \'en\',
        is_test_article INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        created_at TEXT NOT NULL
    )
');

$mapPost = static function (array $r): array {
    return [
        'externalArticleId' => (string) $r['external_article_id'],
        'customerArticleId' => (string) $r['customer_article_id'],
        'slug' => (string) $r['slug'],
        'title' => (string) $r['title'],
        'excerpt' => (string) $r['excerpt'],
        'contentHtml' => (string) $r['content_html'],
        'contentMarkdown' => (string) $r['content_markdown'],
        'seoTitle' => (string) $r['seo_title'],
        'seoDescription' => (string) $r['seo_description'],
        'canonicalUrl' => $r['canonical_url'],
        'featuredImageUrl' => $r['featured_image_url'],
        'featuredImageAltText' => $r['featured_image_alt_text'],
        'categories' => json_decode((string) ($r['categories_json'] ?? '[]'), true) ?: [],
        'tags' => json_decode((string) ($r['tags_json'] ?? '[]'), true) ?: [],
        'status' => (string) $r['status'],
        'publishedUrl' => $r['published_url'],
        'publishedAt' => $r['published_at'],
        'scheduledFor' => $r['scheduled_for'],
        'language' => (string) $r['language'],
        'isTestArticle' => ((int) ($r['is_test_article'] ?? 0)) === 1,
        'updatedAt' => (string) $r['updated_at'],
    ];
};

$adapter = new LaravelEloquentAdapter(
    $pdo,
    $siteUrl,
    function (string $extId) use ($pdo, $mapPost): ?array {
        $stmt = $pdo->prepare('SELECT * FROM blog_posts WHERE external_article_id = ? LIMIT 1');
        $stmt->execute([$extId]);
        $row = $stmt->fetch(PDO::FETCH_ASSOC);
        return $row ? $mapPost($row) : null;
    },
    function (array $article) use ($pdo, $siteUrl, $mapPost): array {
        $now = gmdate('c');
        $slug = HtmlSanitizer::sanitizeSlug((string) ($article['slug'] ?? $article['title']));
        $custId = 'laravel_' . bin2hex(random_bytes(6));
        $isTest = !empty($article['isTestArticle']);
        $status = (string) ($article['status'] ?? 'draft');
        $pubUrl = ($status === 'published' && !$isTest) ? "{$siteUrl}/blog/{$slug}" : "{$siteUrl}/blog/preview/{$slug}";
        $stmt = $pdo->prepare('
            INSERT INTO blog_posts (
                customer_article_id, external_article_id, slug, title, excerpt, content_html,
                content_markdown, seo_title, seo_description, canonical_url, featured_image_url,
                featured_image_alt_text, categories_json, tags_json, status, published_url,
                published_at, scheduled_for, language, is_test_article, updated_at, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ');
        $stmt->execute([
            $custId,
            (string) $article['externalArticleId'],
            $slug,
            (string) $article['title'],
            (string) ($article['excerpt'] ?? ''),
            (string) $article['sanitizedHtml'],
            (string) ($article['contentMarkdown'] ?? ''),
            (string) ($article['seoTitle'] ?? $article['title']),
            (string) ($article['seoDescription'] ?? $article['excerpt'] ?? ''),
            (string) ($article['canonicalUrl'] ?? $pubUrl),
            $article['storedFeaturedImageUrl'] ?? ($article['featuredImage']['url'] ?? null),
            $article['featuredImage']['altText'] ?? null,
            json_encode($article['categories'] ?? [], JSON_UNESCAPED_SLASHES),
            json_encode($article['tags'] ?? [], JSON_UNESCAPED_SLASHES),
            $status,
            $pubUrl,
            $status === 'published' ? ($article['publishedAt'] ?? $now) : null,
            $article['scheduledFor'] ?? null,
            (string) ($article['language'] ?? 'en'),
            $isTest ? 1 : 0,
            $now,
            $now,
        ]);
        $sel = $pdo->prepare('SELECT * FROM blog_posts WHERE external_article_id = ? LIMIT 1');
        $sel->execute([(string) $article['externalArticleId']]);
        return $mapPost($sel->fetch(PDO::FETCH_ASSOC));
    },
    function (string $extId, array $patch) use ($pdo, $siteUrl, $mapPost): ?array {
        $sel = $pdo->prepare('SELECT * FROM blog_posts WHERE external_article_id = ? LIMIT 1');
        $sel->execute([$extId]);
        $existing = $sel->fetch(PDO::FETCH_ASSOC);
        if (!$existing) {
            return null;
        }
        $now = gmdate('c');
        $slug = HtmlSanitizer::sanitizeSlug((string) ($patch['slug'] ?? $existing['slug']));
        $status = (string) ($patch['status'] ?? $existing['status']);
        $isTest = ((int) $existing['is_test_article']) === 1;
        $pubUrl = ($status === 'published' && !$isTest) ? "{$siteUrl}/blog/{$slug}" : (string) $existing['published_url'];
        $upd = $pdo->prepare('
            UPDATE blog_posts SET
                slug = ?, title = ?, excerpt = ?, content_html = ?, seo_title = ?,
                seo_description = ?, featured_image_url = ?, status = ?, published_url = ?, updated_at = ?
            WHERE external_article_id = ?
        ');
        $upd->execute([
            $slug,
            (string) ($patch['title'] ?? $existing['title']),
            (string) ($patch['excerpt'] ?? $existing['excerpt']),
            (string) ($patch['sanitizedHtml'] ?? $existing['content_html']),
            (string) ($patch['seoTitle'] ?? $existing['seo_title']),
            (string) ($patch['seoDescription'] ?? $existing['seo_description']),
            $patch['storedFeaturedImageUrl'] ?? $existing['featured_image_url'],
            $status,
            $pubUrl,
            $now,
            $extId,
        ]);
        $sel->execute([$extId]);
        return $mapPost($sel->fetch(PDO::FETCH_ASSOC));
    },
    function (array $image) use ($siteUrl, $mediaDir): array {
        $ext = preg_replace('/[^a-z0-9.]/i', '', pathinfo((string) $image['filename'], PATHINFO_EXTENSION)) ?: 'png';
        $safe = HtmlSanitizer::sanitizeSlug((string) $image['slug']);
        $hash = substr(hash('sha256', (string) $image['bytes']), 0, 10);
        $fname = "{$safe}-{$hash}.{$ext}";
        file_put_contents(rtrim($mediaDir, '/') . '/' . $fname, (string) $image['bytes']);
        return ['url' => "{$siteUrl}/uploads/gwa/{$fname}"];
    }
);

$method = strtoupper($_SERVER['REQUEST_METHOD'] ?? 'GET');
$requestUri = $_SERVER['REQUEST_URI'] ?? '/';
$path = parse_url($requestUri, PHP_URL_PATH) ?: '/';

if (str_starts_with($path, '/api/growaimaster/v1') || str_starts_with($path, '/api/growwithai/v1')) {
    $rawBody = in_array($method, ['GET', 'HEAD'], true) ? '' : (file_get_contents('php://input') ?: '');
    $isHttps = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off')
        || (($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '') === 'https');
    $res = ConnectorRouter::dispatch($method, $requestUri, getLaravelRequestHeaders(), $rawBody, [
        'credentials' => [
            'siteId' => (string) (getenv('GROWAIMASTER_SITE_ID') ?: getenv('GROWWITHAI_SITE_ID') ?: ''),
            'keyId' => (string) (getenv('GROWAIMASTER_KEY_ID') ?: getenv('GROWWITHAI_KEY_ID') ?: ''),
            'signingSecret' => (string) (getenv('GROWAIMASTER_SIGNING_SECRET') ?: getenv('GROWWITHAI_SIGNING_SECRET') ?: ''),
            'secondaryKeyId' => (getenv('GROWAIMASTER_SECONDARY_KEY_ID') ?: getenv('GROWWITHAI_SECONDARY_KEY_ID')) ?: null,
            'secondarySigningSecret' => (getenv('GROWAIMASTER_SECONDARY_SIGNING_SECRET') ?: getenv('GROWWITHAI_SECONDARY_SIGNING_SECRET')) ?: null,
            'secondaryExpiresAt' => (getenv('GROWAIMASTER_SECONDARY_EXPIRES_AT') ?: getenv('GROWWITHAI_SECONDARY_EXPIRES_AT')) ?: null,
        ],
        'adapter' => $adapter,
        'nonceStore' => $adapter,
        'idempotencyStore' => $adapter,
        'framework' => 'laravel',
        'requireHttps' => (getenv('GWA_REQUIRE_HTTPS') ?: 'true') !== 'false',
        'isHttps' => $isHttps,
        'allowEphemeralNonceStore' => false,
        'skipMediaFetchSsrfInTests' => (getenv('GWA_ALLOW_LOCAL_MEDIA_FETCH') ?: '') === 'true',
    ]);
    http_response_code($res['status']);
    foreach ($res['headers'] as $k => $v) {
        header("{$k}: {$v}");
    }
    echo json_encode($res['body'], JSON_UNESCAPED_SLASHES);
    exit;
}

if (str_starts_with($path, '/uploads/gwa/')) {
    $file = basename($path);
    $full = rtrim($mediaDir, '/') . '/' . $file;
    if (is_file($full)) {
        header('Content-Type: image/png');
        readfile($full);
        exit;
    }
    http_response_code(404);
    exit;
}

if (str_starts_with($path, '/blog/') && !str_starts_with($path, '/blog/preview/')) {
    $slug = rawurldecode(substr($path, strlen('/blog/')));
    $stmt = $pdo->prepare("SELECT * FROM blog_posts WHERE slug = ? AND is_test_article = 0 AND status = 'published' LIMIT 1");
    $stmt->execute([$slug]);
    $row = $stmt->fetch(PDO::FETCH_ASSOC);
    if (!$row) {
        http_response_code(404);
        header('Content-Type: text/html; charset=utf-8');
        echo '<h1>Not Found</h1>';
        exit;
    }
    header('Content-Type: text/html; charset=utf-8');
    $seoTitle = escHtml((string) ($row['seo_title'] ?: $row['title']));
    $seoDesc = escHtml((string) ($row['seo_description'] ?: $row['excerpt']));
    $canonical = $row['canonical_url'] ? '<link rel="canonical" href="' . escHtml((string) $row['canonical_url']) . '" />' : '';
    $img = $row['featured_image_url']
        ? '<img src="' . escHtml((string) $row['featured_image_url']) . '" alt="' . escHtml((string) ($row['featured_image_alt_text'] ?: $row['title'])) . '" />'
        : '';
    echo "<!DOCTYPE html><html lang=\"" . escHtml((string) ($row['language'] ?: 'en')) . "\"><head><meta charset=\"utf-8\" /><title>{$seoTitle} | Laravel Staging</title><meta name=\"description\" content=\"{$seoDesc}\" />{$canonical}</head><body><main><article data-framework=\"laravel\" data-external-id=\"" . escHtml((string) $row['external_article_id']) . "\"><h1>" . escHtml((string) $row['title']) . "</h1><p>" . escHtml((string) $row['excerpt']) . "</p>{$img}<div class=\"gwa-content\">" . (string) $row['content_html'] . "</div></article></main></body></html>";
    exit;
}

header('Content-Type: text/plain');
echo 'GrowAImaster Laravel Example Ready';
