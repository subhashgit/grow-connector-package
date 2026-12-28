<?php

use GrowWithAI\WebsiteConnector\Laravel\GrowWithAiConnectorController;
use GrowWithAI\WebsiteConnector\Laravel\GrowWithAiConnectorMiddleware;
use Illuminate\Support\Facades\Route;

// In a full Laravel installation, mount the official service provider + route file:
Route::prefix('api/growwithai/v1')
    ->middleware([GrowWithAiConnectorMiddleware::class])
    ->any('/{any?}', [GrowWithAiConnectorController::class, 'handle'])
    ->where('any', '.*');
