export class Viewport { translate(x, y) { return x + y; } }
export function makeViewport() { return new Viewport(); }
