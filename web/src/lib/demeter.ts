import "server-only";

const DEFAULT_URL = "https://cardano-preprod.blockfrost-m1.dmtr.host";

export type Demeter = { url: string; key: string };

/** The Demeter endpoint and key, or null when no key is set. */
export function demeterBase(): Demeter | null {
  const key = (process.env.DEMETER_API_KEY ?? "").trim();
  if (!key) return null;
  const url = ((process.env.DEMETER_URL ?? "").trim() || DEFAULT_URL).replace(/\/$/, "");
  return { url, key };
}

/**
 * Fetch a Blockfrost path, with any query string (e.g. `blocks/latest`), from
 * Demeter, sending the key as a header. Callers pass only paths they have
 * checked.
 */
export function demeterFetch(base: Demeter, path: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  headers.set("project_id", base.key);
  return fetch(`${base.url}/${path}`, { ...init, headers, cache: "no-store" });
}
