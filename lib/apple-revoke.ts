// Ends the app's access at Apple when an account is deleted (DEL-7). Apple's
// two steps: swap the code from the iPhone's sign-in sheet for a token, then
// revoke that token.

import { sign } from "node:crypto";

const APPLE = "https://appleid.apple.com";
// The iPhone app's ID, not the website's Services ID: the code comes from the
// iPhone sheet, and Apple only takes it back from the same client.
const CLIENT_ID = "com.mainichikoto.app";

const encode = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

// Apple's "client secret" is a JWT we sign ourselves, good for five minutes.
function clientSecret() {
  const { APPLE_TEAM_ID, APPLE_KEY_ID, APPLE_PRIVATE_KEY } = process.env;
  if (!APPLE_TEAM_ID || !APPLE_KEY_ID || !APPLE_PRIVATE_KEY) {
    throw new Error(
      "APPLE_TEAM_ID, APPLE_KEY_ID or APPLE_PRIVATE_KEY is not set"
    );
  }
  const now = Math.floor(Date.now() / 1000);
  const body = `${encode({ alg: "ES256", kid: APPLE_KEY_ID })}.${encode({
    iss: APPLE_TEAM_ID,
    iat: now,
    exp: now + 300,
    aud: APPLE,
    sub: CLIENT_ID,
  })}`;
  const signature = sign("sha256", Buffer.from(body), {
    // A key pasted into one line keeps its line breaks as the two characters \n.
    key: APPLE_PRIVATE_KEY.replaceAll("\\n", "\n"),
    dsaEncoding: "ieee-p1363",
  });
  return `${body}.${signature.toString("base64url")}`;
}

// True when Apple has ended the access. Never throws: the person asked for their
// data to go, so the caller deletes the account whatever happens here.
export async function revokeApple(
  code: string,
  fetcher: typeof fetch = fetch
): Promise<boolean> {
  try {
    const client = { client_id: CLIENT_ID, client_secret: clientSecret() };
    const signal = AbortSignal.timeout(5000); // for both requests together

    async function post(path: string, form: Record<string, string>) {
      const response = await fetcher(`${APPLE}${path}`, {
        method: "POST",
        body: new URLSearchParams({ ...client, ...form }),
        signal,
      });
      if (!response.ok) {
        throw new Error(
          `${path} answered ${response.status}: ${await response.text()}`
        );
      }
      return response;
    }

    const exchange = await post("/auth/token", {
      grant_type: "authorization_code",
      code,
    });
    const { refresh_token } = (await exchange.json()) as {
      refresh_token?: string;
    };
    if (!refresh_token) throw new Error("/auth/token sent no token");
    await post("/auth/revoke", {
      token: refresh_token,
      token_type_hint: "refresh_token",
    });
    return true;
  } catch (error) {
    console.error("Couldn’t end the app’s access at Apple:", error);
    return false;
  }
}
