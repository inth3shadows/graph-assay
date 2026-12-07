<?php
// notifier.php
interface NotifierInterface { public function send(string $msg): void; }

final class EmailNotifier implements NotifierInterface {
  public function send(string $msg): void {}
}

final class Thing {
  public function __construct(private NotifierInterface $notifier) {}
  public function run(): void { $this->notifier->send('hi'); }
}
