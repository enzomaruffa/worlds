import { config } from "../config";

const VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const VERIFY_TIMEOUT_MS = 5000;
const MAX_TOKEN_CHARS = 2048;

export const turnstileConfigured = (): boolean => !!config.turnstileSecret;

// Whether Cloudflare vouches for this widget answer. Anything but a clear yes is a no.
export async function turnstilePasses(token: string): Promise<boolean> {
  if (!config.turnstileSecret || !token || token.length > MAX_TOKEN_CHARS) return false;
  try {
    const res = await fetch(config.turnstileVerifyUrl ?? VERIFY_URL, {
      method: "POST",
      body: new URLSearchParams({ secret: config.turnstileSecret, response: token }),
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
      redirect: "error",
    });
    if (!res.ok) return false;
    const body = (await res.json()) as { success?: unknown };
    return body?.success === true;
  } catch {
    return false;
  }
}
