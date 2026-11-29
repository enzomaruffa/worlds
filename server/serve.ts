import type { Stored } from "./blobstore";

export interface ServeOptions {
  cacheControl: string;
  contentType?: string;
  extraHeaders?: Record<string, string>;
}

// Above this, an ETag is size+mtime so a big file is never read just to validate it.
const STRONG_ETAG_MAX_BYTES = 8 * 1024 * 1024;
const ETAG_CACHE_ENTRIES = 1000;

type Body = Stored["body"] & {
  name?: string;
  type?: string;
  arrayBuffer?: () => Promise<ArrayBuffer>;
  slice?: (start: number, end: number) => Blob;
  presign?: unknown;
  stream?: () => ReadableStream;
};

// Response takes an S3 object only bare, and answers with a redirect to a presigned URL
// the browser may not be able to reach, so its bytes are streamed through instead.
function sendable(body: Body): BodyInit {
  return typeof body.presign === "function" ? body.stream!() : (body as BodyInit);
}

const etagCache = new Map<string, string>();

function weakEtag(st: Stored): string {
  return `W/"${st.size}-${Math.floor(st.mtime)}"`;
}

export async function etagFor(st: Stored): Promise<string> {
  if (st.etag) return st.etag;
  const body = st.body as Body;
  if (st.size > STRONG_ETAG_MAX_BYTES || typeof body.arrayBuffer !== "function") return weakEtag(st);
  const key = body.name ? `${body.name}:${st.size}:${st.mtime}` : null;
  if (key) {
    const hit = etagCache.get(key);
    if (hit) {
      etagCache.delete(key);
      etagCache.set(key, hit);
      return hit;
    }
  }
  let etag: string;
  try {
    etag = `"${Bun.hash(await body.arrayBuffer()).toString(16)}"`;
  } catch {
    return weakEtag(st);
  }
  if (key) {
    etagCache.set(key, etag);
    if (etagCache.size > ETAG_CACHE_ENTRIES) etagCache.delete(etagCache.keys().next().value!);
  }
  return etag;
}

const opaque = (tag: string) => tag.trim().replace(/^W\//, "");

function noneMatch(header: string, etag: string): boolean {
  if (header.trim() === "*") return true;
  const want = opaque(etag);
  return header.split(",").some((t) => opaque(t) === want);
}

// The weak size+mtime tag counts here: it changes whenever Last-Modified would.
function ifRangeMatches(header: string, etag: string, mtime: number): boolean {
  const v = header.trim();
  if (v.startsWith('"') || v.startsWith("W/")) return v === etag;
  const date = Date.parse(v);
  return !Number.isNaN(date) && date === Math.floor(mtime / 1000) * 1000;
}

type Range = { start: number; end: number } | "unsatisfiable" | null;

function parseRange(header: string, size: number): Range {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  if (m[1] === "") {
    const n = Number(m[2]);
    if (n === 0 || size === 0) return "unsatisfiable";
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  if (m[2] !== "" && Number(m[2]) < start) return null;
  if (start >= size) return "unsatisfiable";
  return { start, end: m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1) };
}

export async function serveStored(req: Request, st: Stored, opts: ServeOptions): Promise<Response> {
  const body = st.body as Body;
  const etag = await etagFor(st);
  const lastModified = new Date(st.mtime).toUTCString();
  const headers: Record<string, string> = {
    ...opts.extraHeaders,
    "accept-ranges": "bytes",
    "cache-control": opts.cacheControl,
    etag,
    "last-modified": lastModified,
  };
  const head = req.method === "HEAD";

  const inm = req.headers.get("if-none-match");
  const ims = req.headers.get("if-modified-since");
  const notModified = inm
    ? noneMatch(inm, etag)
    : ims !== null && Math.floor(st.mtime / 1000) * 1000 <= Date.parse(ims);
  if (notModified) return new Response(null, { status: 304, headers });

  const type = opts.contentType ?? (st.type || body.type || undefined);
  if (type) headers["content-type"] = type;

  const rangeHeader = req.headers.get("range");
  const ifRange = req.headers.get("if-range");
  const range =
    rangeHeader && !rangeHeader.includes(",") && typeof body.slice === "function" && (!ifRange || ifRangeMatches(ifRange, etag, st.mtime))
      ? parseRange(rangeHeader, st.size)
      : null;

  if (range === "unsatisfiable") {
    headers["content-range"] = `bytes */${st.size}`;
    return new Response(null, { status: 416, headers });
  }
  if (range) {
    headers["content-range"] = `bytes ${range.start}-${range.end}/${st.size}`;
    headers["content-length"] = String(range.end - range.start + 1);
    return new Response(head ? null : sendable(body.slice!(range.start, range.end + 1) as Body), { status: 206, headers });
  }
  headers["content-length"] = String(st.size);
  return new Response(head ? null : sendable(body), { headers });
}
