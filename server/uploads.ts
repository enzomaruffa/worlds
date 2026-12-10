import { LIMITS } from "./config";
import { WorldsError, json } from "./errors";
import { store } from "./blobstore";
import { serveStored } from "./serve";
import { identityFrom, requireCsrf, type Identity } from "./identity";
import { sitePolicies } from "./policies";
import { contributes } from "./rules";

const UPLOAD_NAME = /^[\w][\w. -]{0,127}$/;

export async function putUpload(req: Request, site: string): Promise<Response> {
  requireCsrf(req);
  const who = identityFrom(req);
  // The file is the raw body: Cloudflare's WAF refuses form bodies that carry HTML.
  const type = req.headers.get("content-type") ?? "";
  if (/^(multipart\/form-data|application\/x-www-form-urlencoded)/i.test(type)) {
    throw new WorldsError("invalid_request", "send the file as the raw request body with ?name=<name> (reload the page for the current worlds.js)");
  }
  const file = await req.blob();
  if (file.size > LIMITS.uploadBytes) {
    throw new WorldsError("payload_too_large", `file exceeds ${LIMITS.uploadBytes / 1024 / 1024}MB`);
  }
  const name = new URL(req.url).searchParams.get("name") || "upload.bin";
  if (!UPLOAD_NAME.test(name) || name.includes("..")) {
    throw new WorldsError("invalid_request", "bad upload name");
  }
  await requireUploadWrite(site, name, who);
  const used = await store.uploadsBytes(site);
  if (used + file.size > LIMITS.uploadsPerSiteBytes) {
    throw new WorldsError("quota_exceeded", "site upload quota (1GB) reached");
  }
  const { size } = await store.putUpload(site, name, file);
  return json({
    url: `/u/${site}/${encodeURIComponent(name)}`,
    name,
    size,
    content_type: type || "application/octet-stream",
  });
}

export async function listUploads(site: string): Promise<Response> {
  const items = (await store.listUploads(site)).map((f) => ({
    ...f,
    url: `/u/${site}/${encodeURIComponent(f.name)}`,
  }));
  return json({ items, next_cursor: null });
}

export async function deleteUpload(req: Request, site: string, name: string): Promise<Response> {
  requireCsrf(req);
  const who = identityFrom(req);
  const decoded = decodeName(name);
  if (!(await contributes(site, who))) throw new WorldsError("forbidden", "only a site contributor may delete uploads");
  const deleted = await store.deleteUpload(site, decoded);
  return json({ deleted, name });
}

async function requireUploadWrite(site: string, name: string, who: Identity): Promise<void> {
  const ownerOnly = (await sitePolicies(site)).uploads.write === "owner";
  if (!ownerOnly && !(await store.readUpload(site, name))) return;
  if (await contributes(site, who)) return;
  throw new WorldsError("forbidden", ownerOnly ? "only a site contributor may upload here" : `only a site contributor may replace "${name}"`);
}

export async function serveUpload(req: Request, site: string, name: string): Promise<Response> {
  const decoded = decodeName(name);
  const st = await store.readUpload(site, decoded);
  if (!st) throw new WorldsError("not_found", "no such upload");
  return serveStored(req, st, {
    cacheControl: "private, max-age=60",
    contentType: contentType(decoded),
    extraHeaders: {
      // /u/ answers on every host, the apex (which serves the deploy + profile UI)
      // included, so markup here would run as same-origin script on the platform
      // itself. Uploads are user data — served as bytes, never as an active document.
      "content-disposition": ACTIVE.test(decoded) ? "attachment" : "inline",
      "x-content-type-options": "nosniff",
    },
  });
}

// Types a browser will execute or treat as same-origin markup.
const ACTIVE = /\.(html?|xhtml|svg|xml|js|mjs|css)$/i;

const TYPES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", avif: "image/avif", ico: "image/x-icon",
  mp3: "audio/mpeg", ogg: "audio/ogg", wav: "audio/wav", m4a: "audio/mp4",
  mp4: "video/mp4", webm: "video/webm", pdf: "application/pdf",
  json: "application/json", txt: "text/plain; charset=utf-8", csv: "text/csv",
  glb: "model/gltf-binary", gltf: "model/gltf+json",
};

function contentType(name: string): string {
  const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  return TYPES[ext] ?? "application/octet-stream";
}

// Reads and deletes validate the name the same way writes do. Upload names are flat
// by construction, so anything with a path separator in it is an attempt to address a
// different site's bucket — the store would refuse, but as a silent "nothing deleted".
function decodeName(name: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(name);
  } catch {
    throw new WorldsError("invalid_request", "bad upload name");
  }
  if (!UPLOAD_NAME.test(decoded)) throw new WorldsError("invalid_request", "bad upload name");
  return decoded;
}
