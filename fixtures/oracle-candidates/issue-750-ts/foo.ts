export class Bar {
  doIt(): number {
    return 1;
  }
}

export class Decoy {
  doIt(): number {
    return 2;
  }
}

export class Foo {
  static factory(): Bar {
    return new Bar();
  }
}
