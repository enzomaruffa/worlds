import { sql } from "../db";
import type { CollectionRule } from "../policies";
import { tokenLabels } from "../tokenstore";

// A document names its author in `created_by`, the canonical handle: the local part of
// their email. The open origin drops it, or, under `expose_author`, shows the handle the
// author chose for themselves. A writer token's documents name it `token:<id>`, shown
// as `token:<label>`. An anonymous visitor's are `anon:<daily hash>`, shown as `anonymous`.
export async function redactDocs(docs: unknown[], rule: CollectionRule | null): Promise<unknown[]> {
  const authored = docs.filter((d): d is Record<string, unknown> => !!d && typeof d === "object" && "created_by" in d);
  const handles = rule?.expose_author ? await chosenHandles(authored.map((d) => String(d.created_by))) : null;
  return docs.map((d) => {
    if (!authored.includes(d as Record<string, unknown>)) return d;
    const copy = { ...(d as Record<string, unknown>) };
    if (handles) copy.created_by = handles.get(String(copy.created_by)) ?? copy.created_by;
    else delete copy.created_by;
    return copy;
  });
}

const TOKEN_AUTHOR = "token:";
const ANON_AUTHOR = "anon:";

export async function chosenHandles(authors: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(authors)];
  const canonicals = unique.filter((a) => !a.startsWith(TOKEN_AUTHOR) && !a.startsWith(ANON_AUTHOR));
  const tokenIds = unique.filter((a) => a.startsWith(TOKEN_AUTHOR)).map((a) => a.slice(TOKEN_AUTHOR.length));
  const out = new Map<string, string>();
  for (const a of unique) if (a.startsWith(ANON_AUTHOR)) out.set(a, "anonymous");
  for (const [id, label] of await tokenLabels(tokenIds)) out.set(`${TOKEN_AUTHOR}${id}`, `${TOKEN_AUTHOR}${label}`);
  if (!canonicals.length) return out;
  const rows = (await sql.unsafe(
    `SELECT canonical, handle FROM profiles WHERE canonical IN (${canonicals.map((_, i) => `$${i + 1}`).join(", ")})`,
    canonicals,
  )) as { canonical: string; handle: string }[];
  for (const r of rows) out.set(r.canonical, r.handle);
  return out;
}
