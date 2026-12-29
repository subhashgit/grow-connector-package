<?php

declare(strict_types=1);

require_once __DIR__ . '/../vendor/autoload.php';

use GrowAImaster\WebsiteConnector\Adapters\PdoConnectorStore;
use GrowAImaster\WebsiteConnector\ConnectorRouter;

function esc(string $v): string
{
    return htmlspecialchars($v, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
}

function getAllRequestHeaders(): array
{
    $headers = [];
    foreach ($_SERVER as $key => $val) {
        if (!is_string($val)) {
            continue;
        }
        if (str_starts_with($key, 'HTTP_')) {
            $name = strtolower(str_replace('_', '-', substr($key, 5)));
            $headers[$name] = $val;
        } elseif ($key === 'CONTENT_TYPE') {
            $headers['content-type'] = $val;
        } elseif ($key === 'CONTENT_LENGTH') {
            $headers['content-length'] = $val;
        }
    }
    return $headers;
}

$port = getenv('PORT') ?: '4104';
$siteUrl = rtrim(getenv('SITE_URL') ?: "http://127.0.0.1:{$port}", '/');
$dbPath = getenv('DB_PATH') ?: (__DIR__ . '/../.data/php-blog.sqlite');
$mediaDir = getenv('MEDIA_DIR') ?: (__DIR__ . '/../.data/uploads');
if (!is_dir(dirname($dbPath))) {
    mkdir(dirname($dbPath), 0775, true);
}

$pdo = new PDO("sqlite:{$dbPath}");
$store = new PdoConnectorStore($pdo, $siteUrl, '/blog', $mediaDir, '/uploads/gwa');

$method = strtoupper($_SERVER['REQUEST_METHOD'] ?? 'GET');
$requestUri = $_SERVER['REQUEST_URI'] ?? '/';
$path = parse_url($requestUri, PHP_URL_PATH) ?: '/';

if (str_starts_with($path, '/api/growaimaster/v1') || str_starts_with($path, '/api/growwithai/v1')) {
    $rawBody = in_array($method, ['GET', 'HEAD'], true) ? '' : (file_get_contents('php://input') ?: '');
    $isHttps = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off')
        || (($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '') === 'https');
    $res = ConnectorRouter::dispatch($method, $requestUri, getAllRequestHeaders(), $rawBody, [
        'credentials' => [
            'siteId' => (string) (getenv('GROWAIMASTER_SITE_ID') ?: getenv('GROWWITHAI_SITE_ID') ?: ''),
            'keyId' => (string) (getenv('GROWAIMASTER_KEY_ID') ?: getenv('GROWWITHAI_KEY_ID') ?: ''),
            'signingSecret' => (string) (getenv('GROWAIMASTER_SIGNING_SECRET') ?: getenv('GROWWITHAI_SIGNING_SECRET') ?: ''),
            'secondaryKeyId' => (getenv('GROWAIMASTER_SECONDARY_KEY_ID') ?: getenv('GROWWITHAI_SECONDARY_KEY_ID')) ?: null,
            'secondarySigningSecret' => (getenv('GROWAIMASTER_SECONDARY_SIGNING_SECRET') ?: getenv('GROWWITHAI_SECONDARY_SIGNING_SECRET')) ?: null,
            'secondaryExpiresAt' => (getenv('GROWAIMASTER_SECONDARY_EXPIRES_AT') ?: getenv('GROWWITHAI_SECONDARY_EXPIRES_AT')) ?: null,
        ],
        'adapter' => $store,
        'nonceStore' => $store,
        'idempotencyStore' => $store,
        'framework' => 'php',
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
        $ext = strtolower(pathinfo($file, PATHINFO_EXTENSION));
        $mime = $ext === 'png' ? 'image/png' : ($ext === 'webp' ? 'image/webp' : 'image/jpeg');
        header("Content-Type: {$mime}");
        readfile($full);
        exit;
    }
    http_response_code(404);
    echo 'Not Found';
    exit;
}

if ($path === '/blog') {
    $rows = $store->listPublicArticles();
    header('Content-Type: text/html; charset=utf-8');
    $items = '';
    foreach ($rows as $r) {
        $items .= '<li><a href="/blog/' . rawurlencode($r['slug']) . '">' . esc($r['title']) . '</a></li>';
    }
    echo "<!DOCTYPE html><html><body><h1>PHP Staging Blog</h1><ul>{$items}</ul></body></html>";
    exit;
}

if (str_starts_with($path, '/blog/') && !str_starts_with($path, '/blog/preview/')) {
    $slug = rawurldecode(substr($path, strlen('/blog/')));
    $stmt = $pdo->prepare("SELECT * FROM gwa_articles WHERE slug = ? AND is_test_article = 0 AND status = 'published' LIMIT 1");
    $stmt->execute([$slug]);
    $row = $stmt->fetch(PDO::FETCH_ASSOC);
    if (!$row) {
        http_response_code(404);
        header('Content-Type: text/html; charset=utf-8');
        echo '<h1>Article Not Found</h1>';
        exit;
    }
    header('Content-Type: text/html; charset=utf-8');
    $seoTitle = esc((string) ($row['seo_title'] ?: $row['title']));
    $seoDesc = esc((string) ($row['seo_description'] ?: $row['excerpt']));
    $canonical = $row['canonical_url'] ? '<link rel="canonical" href="' . esc((string) $row['canonical_url']) . '" />' : '';
    $img = $row['featured_image_url']
        ? '<img src="' . esc((string) $row['featured_image_url']) . '" alt="' . esc((string) ($row['featured_image_alt_text'] ?: $row['title'])) . '" />'
        : '';
    echo "<!DOCTYPE html><html lang=\"" . esc((string) ($row['language'] ?: 'en')) . "\"><head><meta charset=\"utf-8\" /><title>{$seoTitle} | PHP Staging</title><meta name=\"description\" content=\"{$seoDesc}\" />{$canonical}</head><body><main><article data-framework=\"php\" data-external-id=\"" . esc((string) $row['external_article_id']) . "\"><h1>" . esc((string) $row['title']) . "</h1><p>" . esc((string) $row['excerpt']) . "</p>{$img}<div class=\"gwa-content\">" . (string) $row['content_html'] . "</div></article></main></body></html>";
    exit;
}

header('Content-Type: text/plain');
echo 'GrowAImaster PHP Example Ready';
