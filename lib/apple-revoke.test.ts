// Tests for ending the app's access at Apple when an account is deleted
// (DEL-7). Apple is faked: nothing here leaves the machine.
//
//   node --test lib/apple-revoke.test.ts

import { beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { revokeApple } from "./apple-revoke.ts";

const { privateKey, publicKey } = generateKeyPairSync("ec", {
  namedCurve: "P-256",
});
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

let logged: ReturnType<typeof mock.method>;

beforeEach(() => {
  mock.restoreAll();
  logged = mock.method(console, "error", () => {});
  process.env.APPLE_TEAM_ID = "TEAM123456";
  process.env.APPLE_KEY_ID = "KEY1234567";
  process.env.APPLE_PRIVATE_KEY = PEM;
});

type Call = { url: string; form: URLSearchParams; signal?: AbortSignal | null };

// Answers each request with the next reply, and keeps what was sent.
function apple(...replies: Response[]) {
  const calls: Call[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(url),
      form: new URLSearchParams(String(init?.body)),
      signal: init?.signal,
    });
    return replies.shift()!;
  }) as typeof fetch;
  return { fetcher, calls };
}

const token = () => Response.json({ refresh_token: "refresh-1" });
const ok = () => new Response(null, { status: 200 });
const refused = () =>
  Response.json({ error: "invalid_grant" }, { status: 400 });

const decode = (part: string) =>
  JSON.parse(Buffer.from(part, "base64url").toString());

test("exchanges the code, then revokes the token, as the iPhone app", async () => {
  const { fetcher, calls } = apple(token(), ok());

  assert.equal(await revokeApple("code-1", fetcher), true);

  assert.deepEqual(
    calls.map((c) => c.url),
    [
      "https://appleid.apple.com/auth/token",
      "https://appleid.apple.com/auth/revoke",
    ]
  );
  const [exchange, revoke] = calls;
  assert.equal(exchange.form.get("client_id"), "com.mainichikoto.app");
  assert.equal(exchange.form.get("grant_type"), "authorization_code");
  assert.equal(exchange.form.get("code"), "code-1");
  assert.equal(revoke.form.get("client_id"), "com.mainichikoto.app");
  assert.equal(revoke.form.get("token"), "refresh-1");
  assert.equal(revoke.form.get("token_type_hint"), "refresh_token");
  assert.equal(logged.mock.callCount(), 0);
});

test("the client secret is a short-lived JWT signed with the Apple key", async () => {
  const { fetcher, calls } = apple(token(), ok());
  const before = Math.floor(Date.now() / 1000);

  await revokeApple("code-1", fetcher);

  const secret = calls[0].form.get("client_secret")!;
  assert.equal(calls[1].form.get("client_secret"), secret);
  const [header, claims, signature] = secret.split(".");
  assert.deepEqual(decode(header), { alg: "ES256", kid: "KEY1234567" });
  const { iss, sub, aud, iat, exp } = decode(claims);
  assert.deepEqual(
    { iss, sub, aud },
    {
      iss: "TEAM123456",
      sub: "com.mainichikoto.app",
      aud: "https://appleid.apple.com",
    }
  );
  assert.ok(iat >= before);
  assert.ok(exp > iat && exp - iat <= 600);
  assert.ok(
    verify(
      "sha256",
      Buffer.from(`${header}.${claims}`),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(signature, "base64url")
    )
  );
});

test("reads a key saved on one line with \\n for the line breaks", async () => {
  process.env.APPLE_PRIVATE_KEY = PEM.replaceAll("\n", "\\n");
  const { fetcher } = apple(token(), ok());
  assert.equal(await revokeApple("code-1", fetcher), true);
});

test("gives false, not an error, when Apple refuses the code", async () => {
  const { fetcher, calls } = apple(refused());
  assert.equal(await revokeApple("used", fetcher), false);
  assert.equal(calls.length, 1);
  assert.equal(logged.mock.callCount(), 1);
});

test("gives false when Apple refuses to revoke", async () => {
  const { fetcher } = apple(token(), refused());
  assert.equal(await revokeApple("code-1", fetcher), false);
  assert.equal(logged.mock.callCount(), 1);
});

test("gives false when Apple sends no token", async () => {
  const { fetcher, calls } = apple(Response.json({}));
  assert.equal(await revokeApple("code-1", fetcher), false);
  assert.equal(calls.length, 1);
});

test("gives false when Apple can't be reached", async () => {
  const fetcher = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  assert.equal(await revokeApple("code-1", fetcher), false);
  assert.equal(logged.mock.callCount(), 1);
});

test("gives Apple 5 seconds for both requests together", async () => {
  const controller = new AbortController();
  const timeout = mock.method(AbortSignal, "timeout", () => controller.signal);
  // The exchange answers; the revoke hangs until the time runs out.
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(init?.signal, controller.signal);
    if (String(url).endsWith("/token")) return token();
    return new Promise<Response>((_, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new Error("late")));
      controller.abort();
    });
  }) as typeof fetch;

  assert.equal(await revokeApple("code-1", fetcher), false);
  assert.deepEqual(
    timeout.mock.calls.map((c) => c.arguments),
    [[5000]]
  );
});

for (const name of ["APPLE_TEAM_ID", "APPLE_KEY_ID", "APPLE_PRIVATE_KEY"]) {
  test(`gives false without asking Apple when ${name} is missing`, async () => {
    delete process.env[name];
    const { fetcher, calls } = apple();
    assert.equal(await revokeApple("code-1", fetcher), false);
    assert.equal(calls.length, 0);
    assert.equal(logged.mock.callCount(), 1);
  });
}

test("gives false, not an error, when the key can't be read", async () => {
  process.env.APPLE_PRIVATE_KEY = "not a key";
  const { fetcher, calls } = apple();
  assert.equal(await revokeApple("code-1", fetcher), false);
  assert.equal(calls.length, 0);
});
