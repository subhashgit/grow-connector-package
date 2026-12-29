<?php

use GrowAImaster\WebsiteConnector\Laravel\GrowAImasterConnectorController;
use GrowAImaster\WebsiteConnector\Laravel\GrowAImasterConnectorMiddleware;
use Illuminate\Support\Facades\Route;

// Mount primary GrowAImaster Protocol v1 route group + legacy /api/growwithai/v1 alias:
foreach (['api/growaimaster/v1', 'api/growwithai/v1'] as $prefix) {
    Route::prefix($prefix)
        ->middleware([GrowAImasterConnectorMiddleware::class])
        ->any('/{any?}', [GrowAImasterConnectorController::class, 'handle'])
        ->where('any', '.*');
}
