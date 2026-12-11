import { demeterBase, demeterFetch } from "@/lib/demeter";

// Forwards the browser's Blockfrost calls to Demeter, adding the API key on the
// server. Only the paths MeshJS needs to read the chain, evaluate and submit a
// transaction are forwarded; anything else is a 404, so the key cannot be used
// for the rest of the Demeter API through this route.

const HEX = "[0-9a-f]";
const ADDRESS = "addr(?:_test)?1[0-9a-z]+";
const ASSET = `${HEX}{56,120}`;
const HASH = `${HEX}{64}`;

const GET_PATHS = [
  `addresses/${ADDRESS}/utxos`,
  `addresses/${ADDRESS}/utxos/${ASSET}`,
  `assets/${ASSET}`,
  `assets/${ASSET}/addresses`,
  "blocks/latest",
  `blocks/${HASH}`,
  "epochs/latest/parameters",
  "epochs/[0-9]+/parameters",
  "genesis",
  `txs/${HASH}`,
  `txs/${HASH}/utxos`,
  `scripts/${HEX}{56}`,
  `scripts/${HEX}{56}/(?:cbor|json)`,
].map((p) => new RegExp(`^${p}$`));

const POST_PATHS: Record<string, string> = {
  "tx/submit": "application/cbor",
  "utils/txs/evaluate/utxos": "application/json",
};

const QUERY_KEYS = new Set(["page", "count", "order"]);

// A Cardano transaction is at most 16 KiB; evaluate requests also carry the
// UTxOs it spends.
const MAX_BODY_BYTES = 64 * 1024;

type Context = { params: Promise<{ path: string[] }> };

function query(request: Request): string {
  const out = new URLSearchParams();
  for (const [key, value] of new URL(request.url).searchParams) {
    if (QUERY_KEYS.has(key) && /^[0-9a-z]{1,10}$/.test(value)) out.set(key, value);
  }
  const s = out.toString();
  return s ? `?${s}` : "";
}

async function relay(response: Response): Promise<Response> {
  return new Response(await response.arrayBuffer(), {
    status: response.status,
    headers: { "Content-Type": response.headers.get("Content-Type") ?? "application/json" },
  });
}

const notFound = () => Response.json({ error: "not found" }, { status: 404 });
const unconfigured = () =>
  Response.json({ error: "DEMETER_API_KEY is not set on the server" }, { status: 503 });

export async function GET(request: Request, { params }: Context): Promise<Response> {
  const path = (await params).path.join("/");
  if (!GET_PATHS.some((p) => p.test(path))) return notFound();
  const base = demeterBase();
  if (!base) return unconfigured();
  return relay(await demeterFetch(base, path + query(request)));
}

export async function POST(request: Request, { params }: Context): Promise<Response> {
  const path = (await params).path.join("/");
  const contentType = POST_PATHS[path];
  if (!contentType) return notFound();
  const base = demeterBase();
  if (!base) return unconfigured();
  const body = await request.arrayBuffer();
  if (body.byteLength === 0 || body.byteLength > MAX_BODY_BYTES) {
    return Response.json({ error: "request body too large or empty" }, { status: 413 });
  }
  return relay(
    await demeterFetch(base, path, {
      method: "POST",
      headers: { "Content-Type": contentType },
      body,
    }),
  );
}
