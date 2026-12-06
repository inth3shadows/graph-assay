// src/use.ts
import client from './client';

export function importedSend() {
	return client.send('b');
}

export function importedGet() {
	return client.get('b');
}
