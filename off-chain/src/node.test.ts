import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { describe, expect, it } from "vitest";

import { createProvider } from "./node.js";

describe("Demeter provider", () => {
  it("sends the API key as a header to the configured endpoint, not in the URL", async () => {
    const seen: { url?: string; key?: string } = {};
    const server = createServer((req, res) => {
      seen.url = req.url;
      seen.key = req.headers["project_id"] as string | undefined;
      res.writeHead(404, { "Content-Type": "application/json" }).end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const provider = createProvider({
        kind: "blockfrost",
        url: `http://127.0.0.1:${port}`,
        apiKey: "test-key",
      });
      await provider.fetchBlockInfo("latest").catch(() => undefined);
    } finally {
      server.close();
    }
    expect(seen.key).toBe("test-key");
    expect(seen.url).toBe("/blocks/latest");
  });
});
