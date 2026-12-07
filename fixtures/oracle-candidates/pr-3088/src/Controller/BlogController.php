<?php
#[Route('/blog')]
class BlogController {
    #[Route('/', name: 'blog_index', methods: ['GET'])]
    public function index(): array {
        return ['Hello'];
    }

    #[Route('/{slug}', name: 'blog_show', methods: ['GET'])]
    public function show(string $slug): array {
        return ['Post: ' . $slug];
    }
}
