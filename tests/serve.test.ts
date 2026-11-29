import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Stored } from "../server/blobstore";
import { etagFor, serveStored } from "../server/serve";

let dir: string;
const BYTES = new TextEncoder().encode("0123456789abcdefghijklmnopqrstuvwxyz");
const OPTS = { cacheControl: "private, max-age=3600" };

async function stored(name: string, data: Uint8Array): Promise<Stored> {
  const path = join(dir, name);
  await Bun.write(path, data);
  const s = await stat(path);
  return { body: Bun.file(path), size: s.size, mtime: s.mtime.getTime() };
}

function get(headers: Record<string, string> = {}, method = "GET") {
  return new Request("http://x/f.bin", { method, headers });
}

const text = (res: Response) => res.text();

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "world-serve-"));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("serveStored", () => {
  test("full GET advertises ranges and validators", async () => {
    const st = await stored("a.bin", BYTES);
    const res = await serveStored(get(), st, { ...OPTS, extraHeaders: { "x-content-type-options": "nosniff" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(res.headers.get("content-length")).toBe(String(BYTES.length));
    expect(res.headers.get("cache-control")).toBe("private, max-age=3600");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("etag")).toMatch(/^"[0-9a-f]+"$/);
    expect(res.headers.get("last-modified")).toBe(new Date(st.mtime).toUTCString());
    expect(await text(res)).toBe("0123456789abcdefghijklmnopqrstuvwxyz");
  });

  test("bytes=0-9, bytes=10- and bytes=-5 answer 206 with the right slice", async () => {
    const st = await stored("b.bin", BYTES);
    const cases: [string, string, string][] = [
      ["bytes=0-9", "0123456789", "bytes 0-9/36"],
      ["bytes=10-", "abcdefghijklmnopqrstuvwxyz", "bytes 10-35/36"],
      ["bytes=-5", "vwxyz", "bytes 31-35/36"],
      ["bytes=30-999", "uvwxyz", "bytes 30-35/36"],
    ];
    for (const [range, body, contentRange] of cases) {
      const res = await serveStored(get({ range }), st, OPTS);
      expect(res.status).toBe(206);
      expect(res.headers.get("content-range")).toBe(contentRange);
      expect(res.headers.get("content-length")).toBe(String(body.length));
      expect(res.headers.get("accept-ranges")).toBe("bytes");
      expect(await text(res)).toBe(body);
    }
  });

  test("a range past the end is 416, a multi-range is a full 200", async () => {
    const st = await stored("c.bin", BYTES);
    const past = await serveStored(get({ range: "bytes=36-" }), st, OPTS);
    expect(past.status).toBe(416);
    expect(past.headers.get("content-range")).toBe("bytes */36");
    const multi = await serveStored(get({ range: "bytes=0-1,5-6" }), st, OPTS);
    expect(multi.status).toBe(200);
    expect(await text(multi)).toBe("0123456789abcdefghijklmnopqrstuvwxyz");
    const garbage = await serveStored(get({ range: "items=0-1" }), st, OPTS);
    expect(garbage.status).toBe(200);
  });

  test("HEAD sends the same headers and no body", async () => {
    const st = await stored("d.bin", BYTES);
    const full = await serveStored(get({}, "HEAD"), st, OPTS);
    expect(full.status).toBe(200);
    expect(full.headers.get("content-length")).toBe("36");
    expect(full.body).toBeNull();
    const part = await serveStored(get({ range: "bytes=0-9" }, "HEAD"), st, OPTS);
    expect(part.status).toBe(206);
    expect(part.headers.get("content-length")).toBe("10");
    expect(part.body).toBeNull();
  });

  test("If-Range: a stale validator gets the full file, the current one gets the range", async () => {
    const st = await stored("e.bin", BYTES);
    const etag = await etagFor(st);
    const stale = await serveStored(get({ range: "bytes=0-9", "if-range": '"stale"' }), st, OPTS);
    expect(stale.status).toBe(200);
    expect(await text(stale)).toHaveLength(36);
    const fresh = await serveStored(get({ range: "bytes=0-9", "if-range": etag }), st, OPTS);
    expect(fresh.status).toBe(206);
    const byDate = await serveStored(get({ range: "bytes=0-9", "if-range": new Date(st.mtime).toUTCString() }), st, OPTS);
    expect(byDate.status).toBe(206);
    const oldDate = await serveStored(get({ range: "bytes=0-9", "if-range": new Date(st.mtime - 60_000).toUTCString() }), st, OPTS);
    expect(oldDate.status).toBe(200);
  });

  test("If-None-Match matches weakly, in lists and as *", async () => {
    const st = await stored("f.bin", BYTES);
    const etag = await etagFor(st);
    for (const inm of [etag, `W/${etag}`, `"other", ${etag}`, "*"]) {
      const res = await serveStored(get({ "if-none-match": inm }), st, OPTS);
      expect(res.status).toBe(304);
      expect(res.headers.get("etag")).toBe(etag);
    }
    expect((await serveStored(get({ "if-none-match": '"other"' }), st, OPTS)).status).toBe(200);
  });

  test("a file over 8 MiB gets a weak size-mtime ETag without being read", async () => {
    const st = await stored("big.bin", new Uint8Array(9 * 1024 * 1024));
    const read = spyOn(st.body as Blob, "arrayBuffer");
    const res = await serveStored(get({ range: "bytes=-4" }), st, OPTS);
    expect(res.headers.get("etag")).toBe(`W/"${st.size}-${st.mtime}"`);
    expect(res.status).toBe(206);
    expect(res.headers.get("content-length")).toBe("4");
    expect(read).not.toHaveBeenCalled();
    const resumed = await serveStored(get({ range: "bytes=100-", "if-range": res.headers.get("etag")! }), st, OPTS);
    expect(resumed.status).toBe(206);
    expect(read).not.toHaveBeenCalled();
  });

  test("small-file ETags are hashed once per version", async () => {
    const st = await stored("g.bin", BYTES);
    const first = await etagFor(st);
    const read = spyOn(st.body as Blob, "arrayBuffer");
    expect(await etagFor(st)).toBe(first);
    expect(read).not.toHaveBeenCalled();
  });
});
