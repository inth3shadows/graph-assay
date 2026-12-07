<?php
// RequestSubscriber.php
final class RequestSubscriber implements EventSubscriberInterface {
  public static function getSubscribedEvents(): array {
    return [KernelEvents::REQUEST => ['onRequest', 100]];
  }
  public function onRequest($event): void {}
}
