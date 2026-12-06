// src/box.ts
export class Box {
	#secret(): number {
		return 1;
	}

	static open(box: Box): number {
		return box.#secret();
	}
}
