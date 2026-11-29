// Operator shell: `bun server/admin.ts token …` inside the container. Shell access is
// the root of trust, so this is the only way to mint an owner token.
import { initDb, dbReady } from "./db";
import { createToken, expiresIn, listTokens, revokeToken } from "./tokens";
import { WorldsError } from "./errors";

const USAGE = `usage:
  bun server/admin.ts token create-owner --email <e> --label <l> [--expires-days N]
  bun server/admin.ts token list --email <e>
  bun server/admin.ts token revoke <id>`;

const args = process.argv.slice(2);

function flag(name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

function fail(msg: string): never {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

async function main(): Promise<void> {
  const [group, cmd, arg] = args;
  if (group !== "token" || !cmd) fail(USAGE);
  await initDb();
  if (!dbReady()) fail("database unavailable");

  if (cmd === "create-owner") {
    const email = flag("email");
    const label = flag("label");
    if (!email || !label) fail(USAGE);
    const days = flag("expires-days");
    const { id, token } = await createToken({
      kind: "owner",
      owner_email: email,
      label,
      expires_at: expiresIn(days === undefined ? undefined : Number(days)),
    });
    console.log(`✓ owner token ${id} for ${email.toLowerCase()} — shown once, store it now:`);
    console.log(token);
    return;
  }
  if (cmd === "list") {
    const email = flag("email");
    if (!email) fail(USAGE);
    const items = await listTokens(email);
    if (!items.length) return console.log(`no tokens for ${email.toLowerCase()}`);
    for (const t of items) {
      const state = t.revoked_at ? "revoked" : t.expires_at && Date.parse(t.expires_at) <= Date.now() ? "expired" : "active";
      const scope = t.kind === "writer" ? `${t.site} [${t.collections.join(",")}] (${t.ops.join(",")})` : "";
      console.log(`${t.id}  ${t.kind.padEnd(6)}  ${state.padEnd(7)}  ${t.label}  ${scope}`.trimEnd());
    }
    return;
  }
  if (cmd === "revoke") {
    if (!arg) fail(USAGE);
    const t = await revokeToken(arg, null);
    if (!t) fail(`no token "${arg}"`);
    console.log(`✓ revoked ${t.id} (${t.label})`);
    return;
  }
  fail(USAGE);
}

try {
  await main();
  process.exit(0);
} catch (e) {
  fail(e instanceof WorldsError ? e.message : (e as Error).message);
}
