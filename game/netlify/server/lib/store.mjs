// JSON key/value store. On Netlify: one site-wide Netlify Blobs store ("lostdeploy").
// In tests: an in-memory map with the same two methods.

export function memoryStore(seed = {}) {
  const map = new Map(Object.entries(seed).map(([k, v]) => [k, structuredClone(v)]));
  return {
    map,
    async get(key) {
      return map.has(key) ? structuredClone(map.get(key)) : null;
    },
    async set(key, value) {
      map.set(key, structuredClone(value));
    },
    async list(prefix) {
      return [...map.keys()].filter((k) => k.startsWith(prefix));
    },
  };
}

export async function blobsStore(name = "lostdeploy") {
  const { getStore } = await import("@netlify/blobs");
  const store = getStore({ name, consistency: "strong" });
  return {
    async get(key) {
      return (await store.get(key, { type: "json" })) ?? null;
    },
    async set(key, value) {
      await store.setJSON(key, value);
    },
    async list(prefix) {
      const { blobs } = await store.list({ prefix });
      return blobs.map((b) => b.key);
    },
  };
}
