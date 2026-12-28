<?php

declare(strict_types=1);

return [
    'site_id' => env('GROWWITHAI_SITE_ID', ''),
    'key_id' => env('GROWWITHAI_KEY_ID', ''),
    'signing_secret' => env('GROWWITHAI_SIGNING_SECRET', ''),
    'secondary_key_id' => env('GROWWITHAI_SECONDARY_KEY_ID', null),
    'secondary_signing_secret' => env('GROWWITHAI_SECONDARY_SIGNING_SECRET', null),
    'secondary_expires_at' => env('GROWWITHAI_SECONDARY_EXPIRES_AT', null),
    'site_url' => env('SITE_URL', 'http://127.0.0.1:4103'),
    'blog_base_path' => '/blog',
    'require_https' => env('GWA_REQUIRE_HTTPS', true),
];
