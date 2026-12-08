// Passkeys belong to this deployment's owner account. The browser remembers a
// random lookup ID; only the authenticator can sign a fresh login challenge.
import { createHmac, randomBytes } from "node:crypto";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { dbDelete, dbDeleteCount, dbInsert, dbSelectStrict, advanceOwnerPasskeyCounter } from "./_db.js";
import { configuredPreviewOrigins, PRODUCTION_SITE_ORIGIN } from "./_origin.js";
import { ownerNotificationEmail } from "./_owner_email.js";
import { isOwnerAuth, mintOwnerSessionToken } from "./_owner_auth.js";

type Passkey = { credentialId: string; publicKey: string; counter: number };
const cookie = "__Host-gh-owner-challenge";
const validID = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{32}$/.test(v);
const randomID = () => randomBytes(24).toString("base64url");
const ttl = 5 * 60;
type Request = { headers: Record<string, string | string[] | undefined> };
type Response = { setHeader(k: string, v: string): void; status(n: number): { json(v: unknown): void } };

export async function ownerPasskey(
  req: Request,
  res: Response,
  body: Record<string, unknown>,
  secret: string,
) {
  const respond = (status: number, payload: unknown) => res.status(status).json(payload);
  res.setHeader("Cache-Control", "no-store");
  const origin = req.headers.origin;
  const allowed =
    process.env.VERCEL_ENV === "preview" ? configuredPreviewOrigins() : [PRODUCTION_SITE_ORIGIN];
  if (typeof origin !== "string" || !allowed.includes(origin)) return respond(403, { ok: false });
  if (!secret) return respond(503, { ok: false });
  const rpID = new URL(origin).hostname;
  const scope = createHmac("sha256", secret)
    .update("owner-passkey:v1:" + origin + ":" + ownerNotificationEmail())
    .digest("hex");
  const account = "visit_id=is.null&actor=eq.owner&detail->>scope=eq." + scope;
  const now = Math.floor(Date.now() / 1000);
  const register = body.action === "register_begin" || body.action === "register_finish";
  if (register && !isOwnerAuth(String(req.headers.authorization ?? ""), secret, now))
    return respond(401, { ok: false });
  const begin = body.action === "register_begin" || body.action === "signin_begin";
  const device = register && begin ? randomID() : body.device;
  if (!validID(device)) return respond(400, { ok: false });
  const deviceMatch = account + "&event=eq.owner_passkey&booking_id=eq." + device;
  const challengeMatch = account + "&event=eq.owner_passkey_challenge";
  const setCookie = (v: string, age: number) =>
    res.setHeader(
      "Set-Cookie",
      cookie + "=" + v + "; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=" + age,
    );
  const unavailable = () => respond(503, { ok: false });
  const invalid = () => respond(401, { ok: false });
  try {
    let stored: Passkey | undefined;
    if (!register) {
      const key = await dbSelectStrict<{ detail: Passkey }>(
        "gh_events",
        deviceMatch + "&select=detail&limit=1",
      );
      if (!key.ok) return unavailable();
      stored = key.rows[0]?.detail;
      if (!stored) return invalid();
    }
    const kind = register ? "register" : "signin";
    const cutoff = new Date((now - ttl) * 1000).toISOString();
    if (begin) {
      const options = register
        ? await generateRegistrationOptions({
            rpName: "Gatehouse Home Cleaning",
            rpID,
            userName: "Gatehouse owner",
            userID: Uint8Array.from(Buffer.from(scope, "hex")),
            attestationType: "none",
            authenticatorSelection: {
              authenticatorAttachment: "platform",
              residentKey: "preferred",
              userVerification: "required",
            },
          })
        : await generateAuthenticationOptions({
            rpID,
            userVerification: "required",
            allowCredentials: [{ id: stored!.credentialId }],
          });
      const nonce = randomID();
      await dbDelete("gh_events", challengeMatch + "&created_at=lt." + cutoff);
      const inserted = await dbInsert("gh_events", {
        actor: "owner",
        event: "owner_passkey_challenge",
        booking_id: nonce,
        detail: { scope, device, kind, challenge: options.challenge },
      });
      if (!inserted) return unavailable();
      setCookie(nonce, ttl);
      return respond(200, { ok: true, device, options });
    }
    const nonce = String(req.headers.cookie ?? "")
      .split(/;\s*/)
      .find((v) => v.startsWith(cookie + "="))
      ?.slice(cookie.length + 1);
    if (!validID(nonce)) return invalid();
    const match =
      challengeMatch +
      "&booking_id=eq." +
      nonce +
      "&detail->>device=eq." +
      device +
      "&detail->>kind=eq." +
      kind +
      "&created_at=gte." +
      cutoff;
    const pending = await dbSelectStrict<{ detail: { challenge: string } }>(
      "gh_events",
      match + "&select=detail&limit=1",
    );
    if (!pending.ok) return unavailable();
    const challenge = pending.rows[0]?.detail.challenge;
    if (!challenge || (await dbDeleteCount("gh_events", match)) !== 1) return invalid();
    setCookie("", 0);
    const expected = {
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
    };
    if (register) {
      const result = await verifyRegistrationResponse({
        ...expected,
        response: body.response as RegistrationResponseJSON,
      });
      if (!result.verified || !result.registrationInfo) return invalid();
      const cred = result.registrationInfo.credential;
      const inserted = await dbInsert("gh_events", {
        event: "owner_passkey",
        actor: "owner",
        booking_id: device,
        detail: {
          scope,
          credentialId: cred.id,
          publicKey: Buffer.from(cred.publicKey).toString("base64url"),
          counter: cred.counter,
        },
      });
      return inserted ? respond(200, { ok: true, device }) : unavailable();
    }
    const key = stored!;
    const response = body.response as AuthenticationResponseJSON;
    if (response?.id !== key.credentialId) return invalid();
    const result = await verifyAuthenticationResponse({
      ...expected,
      response,
      credential: {
        id: key.credentialId,
        publicKey: Uint8Array.from(Buffer.from(key.publicKey, "base64url")),
        counter: key.counter,
      },
    });
    if (!result.verified) return invalid();
    if (
      result.authenticationInfo.newCounter !== key.counter &&
      !(await advanceOwnerPasskeyCounter(deviceMatch, key.counter, {
        ...key,
        scope,
        counter: result.authenticationInfo.newCounter,
      }))
    )
      return invalid();
    return respond(200, { ok: true, session: mintOwnerSessionToken(secret, now) });
  } catch {
    return invalid();
  }
}
