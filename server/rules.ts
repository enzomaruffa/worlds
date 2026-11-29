import { WorldsError } from "./errors";
import type { Identity } from "./identity";
import { getSite } from "./sites";
import { isContributor } from "./ownership";
import { collectionRule, ruleFor, sitePolicies, type CollectionRule } from "./policies";
import { checkRefs, checkValue, type Ref } from "./docschema";

// The `.world.json` `collections` rules on the private origin. A collection without a
// rule is open to anyone signed in; a rule can only narrow that.

export type WriteOp = "create" | "patch" | "put" | "delete" | "increment";

export async function contributes(site: string, who: Identity): Promise<boolean> {
  const s = await getSite(site);
  return !!s && isContributor(s, who);
}

export async function requireRead(site: string, collection: string, who: Identity): Promise<void> {
  const rule = await ruleFor(site, collection);
  if (rule?.read === "owner" && !(await contributes(site, who))) {
    throw new WorldsError("forbidden", `only a site contributor may read "${collection}"`);
  }
}

export async function readableFilter(site: string, who: Identity): Promise<(collection: string) => boolean> {
  const policies = await sitePolicies(site);
  if (!Object.values(policies.collections).some((r) => r.read === "owner")) return () => true;
  if (await contributes(site, who)) return () => true;
  return (collection) => collectionRule(policies, collection)?.read !== "owner";
}

export async function requireWrite(site: string, collection: string, who: Identity, op: WriteOp): Promise<CollectionRule | null> {
  const rule = await ruleFor(site, collection);
  if (!rule) return null;
  const changesExisting = rule.create_only === true && op !== "create";
  if (rule.write !== "owner" && rule.write !== "token" && !changesExisting) return rule;
  if (rule.write === "token" && who.via !== "token") {
    throw new WorldsError("forbidden", `writes to "${collection}" need an API token`);
  }
  if (!(await contributes(site, who))) {
    throw new WorldsError(
      "forbidden",
      changesExisting ? `only a site contributor may change documents in "${collection}"` : `only a site contributor may write to "${collection}"`,
    );
  }
  return rule;
}

function hasMarkup(value: unknown): boolean {
  if (typeof value === "string") return /[<>]/.test(value);
  if (typeof value === "object" && value !== null) return Object.values(value).some(hasMarkup);
  return false;
}

// `body` is the whole document on create and put, and the patch on a merge: every key
// it carries is checked, and with `fields` declared no other key may appear.
export async function checkRuleBody(site: string, collection: string, rule: CollectionRule | null, body: object): Promise<void> {
  if (!rule) return;
  if (rule.max_bytes !== undefined && Buffer.byteLength(JSON.stringify(body)) > rule.max_bytes) {
    throw new WorldsError("invalid_request", `document exceeds ${rule.max_bytes} bytes, the limit for "${collection}"`);
  }
  if (!rule.fields) return;
  const refs: Ref[] = [];
  for (const [name, value] of Object.entries(body)) {
    const field = Object.hasOwn(rule.fields, name) ? rule.fields[name] : undefined;
    if (!field) throw new WorldsError("invalid_request", `"${collection}" has no field "${name}"`);
    const { violation, refs: found } = checkValue(`collection "${collection}"`, name, value, field);
    if (violation) throw new WorldsError("invalid_request", violation.message);
    if (field.plainText && hasMarkup(value)) throw new WorldsError("invalid_request", `field "${name}" must be plain text, without < or >`);
    refs.push(...found);
  }
  if (refs.length) {
    const violation = await checkRefs(site, refs);
    if (violation) throw new WorldsError("invalid_request", violation.message);
  }
}

export function checkIncrementField(collection: string, rule: CollectionRule | null, field: string): void {
  if (rule?.fields && !Object.hasOwn(rule.fields, field.split(".")[0]!)) {
    throw new WorldsError("invalid_request", `"${collection}" has no field "${field}"`);
  }
}
