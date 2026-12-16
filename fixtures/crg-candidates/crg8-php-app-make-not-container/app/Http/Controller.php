<?php
namespace App\Http;

use App\Support\App;

class Controller
{
    public function handle(): int
    {
        return App::make(\App\Actions\A::class)->execute(1);
    }
}
