// src/types.ts
export type Client = {
	get: (url: string) => number;
	send: (url: string) => number;
};
