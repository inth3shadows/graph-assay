<?php
namespace App\Support;

class App
{
    public static function make(string $name): Report
    {
        return new Report();
    }
}
