import { WorldsError } from "./errors";
import type { Identity } from "./identity";
import { getSite } from "./sites";
import { isContributor } from "./ownership";
import { collectionRule, ruleFor, sitePolicies, type CollectionRule } from "./policies";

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
