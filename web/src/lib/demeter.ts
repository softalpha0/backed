import "server-only";

const DEFAULT_URL = "https://cardano-preprod.blockfrost-m1.demeter.run/api/v0";

/**
 * The Demeter base URL with the API key in it, or null when no key is set.
 * Demeter's Blockfrost port takes the key as the first label of the host name,
 * the same form the off-chain CLI uses.
 */
export function demeterBase(): URL | null {
  const key = (process.env.DEMETER_API_KEY ?? "").trim();
  if (!key) return null;
  const base = new URL((process.env.DEMETER_URL ?? "").trim() || DEFAULT_URL);
  base.hostname = `${key}.${base.hostname}`;
  return base;
}

/**
 * Fetch a Blockfrost path, with any query string (e.g. `blocks/latest`), from
 * Demeter. Callers pass only paths they have checked.
 */
export function demeterFetch(base: URL, path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${base.href.replace(/\/$/, "")}/${path}`, { ...init, cache: "no-store" });
}
