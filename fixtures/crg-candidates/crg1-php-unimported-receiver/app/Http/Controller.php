<?php
namespace App\Http;

use App\Actions\B;

class Controller
{
    public function handle(): void
    {
        app(A::class)->execute(1);
    }
}
