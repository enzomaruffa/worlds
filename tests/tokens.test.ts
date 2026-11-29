import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setEnv } from "./env";

// A SQLite file of its own, set up the way docs.test.ts does it. If another file already
// imported the server modules this lands in that database instead, so the email is unique.
let dataDir: string;
let restoreEnv: () => void;
let db: typeof import("../server/db");
let tokens: typeof import("../server/tokens");
const EMAIL = `unit-${Date.now().toString(36)}@x.com`;

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "worlds-tokens-"));
  restoreEnv = setEnv({ WORLDS_DB: "sqlite", DATABASE_URL: "tokens-test.sqlite", WORLDS_DATA_DIR: dataDir, WORLDS_DEV: "1" });
  db = await import("../server/db");
  await db.initDb();
  tokens = await import("../server/tokens");
});

afterAll(async () => {
  await db.sql`DELETE FROM tokens WHERE owner_email = ${EMAIL}`.catch(() => {});
  await rm(dataDir, { recursive: true, force: true });
  restoreEnv();
});

describe("tokens", () => {

  test("format, hashing and verification", async () => {
    const { id, token } = await tokens.createToken({ kind: "owner", owner_email: EMAIL.toUpperCase(), label: "unit" });
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect(token).toMatch(/^wt_[0-9a-f]{16}_[A-Za-z0-9_-]{43}$/);
    const [row] = await db.sql`SELECT secret_hash FROM tokens WHERE id = ${id}`;
    expect(row.secret_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.secret_hash).not.toContain(token.slice(20));

    const t = await tokens.verifyToken(token);
    expect(t).toMatchObject({ id, kind: "owner", owner_email: EMAIL, site: null, collections: [], ops: [] });
    expect(await tokens.verifyToken(token.slice(0, -1) + (token.endsWith("A") ? "B" : "A"))).toBeNull();
    expect(await tokens.verifyToken(`wt_${id}`)).toBeNull();
  });

  test("writer scope is validated", async () => {
    const base = { kind: "writer" as const, owner_email: EMAIL, label: "w", site: "s1" };
    await expect(tokens.createToken({ ...base, collections: ["ok"], ops: ["nuke"] })).rejects.toThrow();
    await expect(tokens.createToken({ ...base, collections: ["Not OK"], ops: ["read"] })).rejects.toThrow();
    await expect(tokens.createToken({ ...base, collections: [], ops: ["read"] })).rejects.toThrow();
    const { token } = await tokens.createToken({ ...base, collections: ["a", "a", "b"], ops: ["read", "patch"] });
    expect(await tokens.verifyToken(token)).toMatchObject({ kind: "writer", site: "s1", collections: ["a", "b"], ops: ["read", "patch"] });
  });

  test("revoked and expired tokens stop verifying; listing never carries a hash", async () => {
    const live = await tokens.createToken({ kind: "owner", owner_email: EMAIL, label: "live" });
    const gone = await tokens.createToken({ kind: "owner", owner_email: EMAIL, label: "gone", expires_at: new Date(Date.now() - 1000) });
    expect(await tokens.verifyToken(gone.token)).toBeNull();
    expect(await tokens.revokeToken(live.id, "someone@else.com")).toBeNull();
    expect((await tokens.revokeToken(live.id, EMAIL))?.revoked_at).toBeTruthy();
    expect(await tokens.verifyToken(live.token)).toBeNull();

    const items = await tokens.listTokens(EMAIL);
    expect(items.map((t) => t.id)).toContain(live.id);
    const text = JSON.stringify(items);
    expect(text).not.toContain("secret_hash");
    expect(text).not.toContain(live.token.slice(20));
  });
});
