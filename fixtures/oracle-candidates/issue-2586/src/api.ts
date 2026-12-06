export async function fetchApi<T>(path: string): Promise<T> {
  const r = await fetch(path);
  return (await r.json()) as T;
}
