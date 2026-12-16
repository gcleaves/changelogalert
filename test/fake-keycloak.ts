import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

export interface FakeUser {
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  /** Client roles keyed by client id, put in the access token (Keycloak's default). */
  accessRoles?: Record<string, string[]>;
  /** Client roles put in the ID token too (needs a mapper in real Keycloak). */
  idTokenRoles?: Record<string, string[]>;
  /** Override the access token's azp. */
  azp?: string;
  /** Sign the ID token with a wrong nonce. */
  badNonce?: boolean;
  /**
   * When the person last typed their credentials, in seconds. Default: now,
   * as after a real login. Set it in the past to play a silent SSO sign-in
   * that ignored max_age=0.
   */
  authTime?: number;
  /** Extra ID token claims (e.g. groups, hd), and claims only the userinfo endpoint returns. */
  idClaims?: Record<string, unknown>;
  userinfo?: Record<string, unknown>;
}

/**
 * A minimal OpenID provider that behaves like Keycloak for the code flow:
 * discovery, JWKS, a token endpoint that checks the client secret and PKCE,
 * and RS256-signed tokens. `authorize()` stands in for the login screen.
 */
export async function startFakeKeycloak(clientId = "changelog", clientSecret = "s3cret", opts: { autoLogin?: FakeUser; port?: number } = {}) {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const codes = new Map<string, { user: FakeUser; nonce: string; challenge: string; redirectUri: string; maxAge: string | null }>();
  /** Access tokens handed out, for the userinfo endpoint. */
  const issued = new Map<string, FakeUser>();
  /** The max_age of the most recent authorization request, for tests. */
  let lastMaxAge: string | null = null;
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  const server = app.listen(opts.port ?? 0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}/realms/test`;

  app.get("/realms/test/.well-known/openid-configuration", (_req, res) => {
    res.json({
      issuer,
      authorization_endpoint: `${issuer}/protocol/openid-connect/auth`,
      token_endpoint: `${issuer}/protocol/openid-connect/token`,
      jwks_uri: `${issuer}/protocol/openid-connect/certs`,
      userinfo_endpoint: `${issuer}/protocol/openid-connect/userinfo`,
      end_session_endpoint: `${issuer}/protocol/openid-connect/logout`,
      response_types_supported: ["code"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
    });
  });
  app.get("/realms/test/protocol/openid-connect/certs", (_req, res) => void res.json({ keys: [jwk] }));
  app.get("/realms/test/protocol/openid-connect/userinfo", (req, res) => {
    const u = issued.get(req.get("authorization")?.replace(/^Bearer /, "") ?? "");
    if (!u) return void res.status(401).json({ error: "invalid_token" });
    res.json({ sub: u.sub, email: u.email, ...u.userinfo });
  });

  const sign = (claims: Record<string, unknown>) =>
    new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1", typ: "JWT" }).setIssuedAt().setExpirationTime("5m").sign(privateKey);

  app.post("/realms/test/protocol/openid-connect/token", async (req, res) => {
    const basic = req.get("authorization")?.replace(/^Basic /, "");
    const [bid, bsecret] = basic ? Buffer.from(basic, "base64").toString().split(":").map(decodeURIComponent) : [];
    const id = req.body.client_id ?? bid;
    const secret = req.body.client_secret ?? bsecret;
    if (id !== clientId || secret !== clientSecret) return void res.status(401).json({ error: "invalid_client" });
    const grant = codes.get(req.body.code);
    codes.delete(req.body.code);
    if (!grant || grant.redirectUri !== req.body.redirect_uri) return void res.status(400).json({ error: "invalid_grant" });
    const challenge = createHash("sha256").update(String(req.body.code_verifier)).digest("base64url");
    if (challenge !== grant.challenge) return void res.status(400).json({ error: "invalid_grant", error_description: "PKCE" });
    const u = grant.user;
    const resourceAccess = (roles?: Record<string, string[]>) =>
      roles ? Object.fromEntries(Object.entries(roles).map(([c, r]) => [c, { roles: r }])) : undefined;
    const common = { iss: issuer, sub: u.sub, email: u.email, email_verified: u.email_verified ?? true, name: u.name };
    const accessToken = await sign({ ...common, aud: "account", azp: u.azp ?? clientId, resource_access: resourceAccess(u.accessRoles) });
    issued.set(accessToken, u);
    res.json({
      token_type: "Bearer",
      expires_in: 300,
      access_token: accessToken,
      id_token: await sign({ ...common, aud: clientId, azp: clientId, nonce: u.badNonce ? "nope" : grant.nonce, auth_time: u.authTime ?? Math.floor(Date.now() / 1000), resource_access: resourceAccess(u.idTokenRoles), ...u.idClaims }),
    });
  });

  // For trying the dashboard in a browser: the login screen signs `autoLogin` straight in.
  if (opts.autoLogin) {
    const user = opts.autoLogin;
    app.get("/realms/test/protocol/openid-connect/auth", (req, res) => {
      const u = new URL(req.originalUrl, issuer);
      res.redirect(302, new URL(authorize(u.href, user), u.searchParams.get("redirect_uri")!).href);
    });
  }

  const other = await generateKeyPair("RS256");

  return {
    issuer,
    clientId,
    /**
     * Signs an access token the way Keycloak would issue one to another client
     * (e.g. the one Claude signs in with). Claims override the defaults;
     * `forge` signs with a key the realm doesn't publish.
     */
    async accessToken(claims: Record<string, unknown>, opts: { forge?: boolean; userinfo?: FakeUser } = {}) {
      const jwt = new SignJWT({ iss: issuer, typ: "Bearer", email_verified: true, ...claims })
        .setProtectedHeader({ alg: "RS256", kid: "k1", typ: "JWT" })
        .setIssuedAt();
      if (claims.exp === undefined) jwt.setExpirationTime("5m");
      const token = await jwt.sign(opts.forge ? other.privateKey : privateKey);
      // The userinfo endpoint answers for this token as `userinfo`.
      if (opts.userinfo) issued.set(token, opts.userinfo);
      return token;
    },
    clientSecret,
    get lastMaxAge() { return lastMaxAge; },
    /** Plays the Keycloak login screen: returns the callback URL the browser would be sent to. */
    authorize,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };

  function authorize(authorizationUrl: string, user: FakeUser, o: { state?: string } = {}): string {
    const u = new URL(authorizationUrl);
    const code = randomBytes(16).toString("hex");
    codes.set(code, {
      user,
      nonce: u.searchParams.get("nonce")!,
      challenge: u.searchParams.get("code_challenge")!,
      redirectUri: u.searchParams.get("redirect_uri")!,
      maxAge: u.searchParams.get("max_age"),
    });
    lastMaxAge = u.searchParams.get("max_age");
    const back = new URL(u.searchParams.get("redirect_uri")!);
    back.searchParams.set("code", code);
    back.searchParams.set("state", o.state ?? u.searchParams.get("state")!);
    back.searchParams.set("iss", issuer);
    return back.pathname + back.search;
  }
}
