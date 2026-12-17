// The last data of each load of useLive that has a key, in memory. A reload of the browser tab starts with no entry.

// The most entries of the cache. A watch page uses about 12.
export const LIVE_CACHE_LIMIT = 200;

// A Map keeps the order of the inserts. Each read and each write puts its entry at the end, so the first entry is the
// one that was used the longest time ago.
const entries = new Map<string, unknown>();

// The key of a load: its name and each of its parameters, for example liveKey("done", "WT", 50) is "done:WT:=50".
// The name is unique in the web app, so two loads never share a key. The name and each string are encoded, so a ":"
// is only between two parts: the parameters "a:b", "c" and "a", "b:c" give two keys. A parameter that is not a string
// starts with "=", which the encoding never gives: 50 and "50" give two keys, and so do no value and "undefined".
export const liveKey = (name: string, ...params: (string | number | boolean | null | undefined)[]): string =>
  [name, ...params].map((part) => (typeof part === "string" ? encodeURIComponent(part) : `=${String(part)}`)).join(":");

// The saved data of the key, or undefined.
export function savedLive<T>(key: string): T | undefined {
  if (!entries.has(key)) return undefined;
  const data = entries.get(key) as T;
  entries.delete(key);
  entries.set(key, data);
  return data;
}

// Saves the data of the key. At the limit, the entry that was used the longest time ago goes.
export function saveLive<T>(key: string, data: T): void {
  entries.delete(key);
  entries.set(key, data);
  if (entries.size > LIVE_CACHE_LIMIT) entries.delete(entries.keys().next().value as string);
}

// Drops each entry, as a reload of the browser tab does.
export function clearLive(): void {
  entries.clear();
}
