// src/use.ts
import {client} from './client';
import type {Client} from './types';

export function viaImport() {
	const parent = client.create({});
	return parent.extend({});
}

export function viaParam(c: Client) {
	const parent = c.create({});
	return parent.extend({});
}
