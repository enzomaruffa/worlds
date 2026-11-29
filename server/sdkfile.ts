import { join } from "node:path";

const SDK_DIR = new URL("../sdk", import.meta.url).pathname;

export function serveSdk(file: string, immutable: boolean): Promise<Response | null> {
  const f = Bun.file(join(SDK_DIR, file));
  return f.exists().then((ok) =>
    ok
      ? new Response(f, {
          headers: {
            "content-type": "text/javascript; charset=utf-8",
            // Evergreen /worlds.js is no-store so a new SDK reaches every site
            // immediately (Cloudflare rewrites a .js max-age to a multi-hour edge
            // TTL but honors no-store) — sites that need to pin use /v1/worlds.js.
            "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-store",
          },
        })
      : null,
  );
}
