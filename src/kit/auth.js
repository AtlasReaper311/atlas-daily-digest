/**
 * auth.js :: worker-meta-kit v2.1.0 :: the auth convention.
 *
 * Three rules, written once so no Worker re-derives them:
 *
 *   1. Authenticate BEFORE any change. requireAuth() takes the work as a
 *      callback and only calls it once the caller has proved who they
 *      are. There is no way to write "delete first, check later" with
 *      it, which is the exact mistake that let an unauthenticated caller
 *      wipe a cache in a Worker that had its own hand-rolled check.
 *   2. Compare secrets in constant time. Both sides are hashed with
 *      SHA-256 and the two fixed-length digests are XOR-accumulated, so
 *      the comparison time depends on neither where the first differing
 *      byte is nor how long the supplied value is.
 *   3. Fail closed. A secret that is unset or empty rejects every
 *      request; it never means "no auth required".
 *
 * Usage, around the part of a route that changes something:
 *
 *   import { requireAuth } from "./auth.js";
 *
 *   if (request.method === "POST" && url.pathname === "/purge") {
 *     return requireAuth(request, env.PURGE_TOKEN, async () => {
 *       await env.CACHE.delete("all");
 *       return Response.json({ ok: true });
 *     });
 *   }
 *
 * Do not read the request body before requireAuth() has passed. Read it
 * inside the callback.
 *
 * Secrets are set with `wrangler secret put NAME` at the interactive
 * prompt, never in a file or shell history. This module never logs,
 * returns, or echoes a secret or the supplied credential.
 */

const encoder = new TextEncoder();

/**
 * Constant-time string equality.
 *
 * @param {unknown} a
 * @param {unknown} b
 * @returns {Promise<boolean>} false for any non-string input
 */
export async function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const x = new Uint8Array(da);
  const y = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/**
 * Pull the credential out of `Authorization: Bearer <token>`.
 * The scheme is required; a bare header value is not accepted.
 *
 * @param {Request} request
 * @returns {string|null}
 */
export function readBearer(request) {
  const header = request.headers.get("authorization") || "";
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
  return match ? match[1] : null;
}

/**
 * Check the request against a secret without doing any work.
 *
 * @param {Request} request
 * @param {string|undefined} secret - the expected token (env.SOMETHING)
 * @returns {Promise<{ok: true} | {ok: false, reason: "not_configured"|"missing"|"mismatch"}>}
 *   reason is for the caller's own logging; never put it in a response.
 */
export async function authenticate(request, secret) {
  if (typeof secret !== "string" || secret.length === 0) {
    return { ok: false, reason: "not_configured" };
  }
  const supplied = readBearer(request);
  if (supplied === null) return { ok: false, reason: "missing" };
  return (await safeEqual(supplied, secret))
    ? { ok: true }
    : { ok: false, reason: "mismatch" };
}

/**
 * The one 401 every Worker returns. The body is identical for every
 * failure reason so a caller cannot tell a wrong token from an unset one.
 *
 * @param {Record<string,string>} [headers] - extra headers, e.g. CORS
 * @returns {Response}
 */
export function unauthorized(headers = {}) {
  return Response.json(
    { error: "unauthorized" },
    {
      status: 401,
      headers: {
        "www-authenticate": 'Bearer realm="worker"',
        "cache-control": "no-store",
        ...headers,
      },
    },
  );
}

/**
 * Run `work` only if the request carries the right bearer token.
 *
 * @param {Request} request
 * @param {string|undefined} secret
 * @param {() => Response|Promise<Response>} work - the state-changing part
 * @param {object} [options]
 * @param {Record<string,string>} [options.headers] - added to the 401
 * @param {(reason: string) => void} [options.onReject] - called with the
 *   reason on rejection (for logging or counters); its errors are ignored
 * @returns {Promise<Response>}
 */
export async function requireAuth(request, secret, work, options = {}) {
  const result = await authenticate(request, secret);
  if (!result.ok) {
    if (typeof options.onReject === "function") {
      try {
        options.onReject(result.reason);
      } catch {
        // A logging hook must not change the answer.
      }
    }
    return unauthorized(options.headers);
  }
  return work();
}
