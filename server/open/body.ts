import { WorldsError } from "../errors";

// Counted as it streams, so a body without a Content-Length is held to the same cap.
// Malformed JSON reads as null.
export async function readJsonBody(req: Request, cap: number): Promise<unknown> {
  if (Number(req.headers.get("content-length") ?? 0) > cap) throw new WorldsError("payload_too_large", "request body too large");
  if (!req.body) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of req.body) {
    size += chunk.byteLength;
    if (size > cap) throw new WorldsError("payload_too_large", "request body too large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}
