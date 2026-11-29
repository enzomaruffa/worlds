import { sql } from "../db";
import type { CollectionRule } from "../policies";

// A document names its author in `created_by`, the canonical handle: the local part of
// their email. The open origin drops it, or, under `expose_author`, shows the handle the
// author chose for themselves.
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

export async function chosenHandles(canonicals: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(canonicals)];
  if (!unique.length) return new Map();
  const rows = (await sql.unsafe(
    `SELECT canonical, handle FROM profiles WHERE canonical IN (${unique.map((_, i) => `$${i + 1}`).join(", ")})`,
    unique,
  )) as { canonical: string; handle: string }[];
  return new Map(rows.map((r) => [r.canonical, r.handle]));
}
