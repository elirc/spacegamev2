// Keep browser credentials scoped to this tab; native uses SecureStore.
export async function getItemAsync(key: string): Promise<string | null> {
  return typeof sessionStorage === "undefined" ? null : sessionStorage.getItem(key);
}
export async function setItemAsync(key: string, value: string): Promise<void> {
  if (typeof sessionStorage !== "undefined") sessionStorage.setItem(key, value);
}
export async function deleteItemAsync(key: string): Promise<void> {
  if (typeof sessionStorage !== "undefined") sessionStorage.removeItem(key);
}
