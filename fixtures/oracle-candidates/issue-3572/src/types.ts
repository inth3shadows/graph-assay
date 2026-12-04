// src/types.ts
export type Client = {
	create: (o?: object) => Client;
	extend: (o?: object) => Client;
};
