// src/client.ts
import type {Client} from './types';

const makeClient = (): Client => ({}) as Client;

const client = makeClient();

export function sameFileSend() {
	return client.send('a');
}

export function sameFileGet() {
	return client.get('a');
}

export default client;
