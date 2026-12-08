<?php
// app/Http/DashboardController.php
use Inertia\Inertia;

class DashboardController {
  public function show() {
    return Inertia::render('Dashboard', ['title' => 'Home']);
  }
}
