function createCanvas(): HTMLCanvasElement { return document.createElement('canvas'); }
export function run() { const context = createCanvas().getContext('2d')!; context.translate(1, 2); }
