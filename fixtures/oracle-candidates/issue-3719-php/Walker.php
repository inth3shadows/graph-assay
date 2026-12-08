<?php // Walker.php
class Walker {
    public function a(Node $parent) { return $parent->tag(); }
    public function b(Node $self) { return $self->tag(); }
    public function d(Node $up) { return $up->tag(); }
}
