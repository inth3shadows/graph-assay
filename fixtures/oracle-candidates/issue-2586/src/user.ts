import { fetchApi } from "./api";
interface User { id: number }

export async function plain(): Promise<User> {
  return fetchApi<User>("/me");
}
export async function awaited(): Promise<User> {
  return await fetchApi<User>("/me");
}
export async function awaitedNoTypeArgs(): Promise<unknown> {
  return await fetchApi("/me");
}
