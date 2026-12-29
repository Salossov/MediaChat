import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { microsoftEnabled, microsoftProfile, microsoftUrl } from "./microsoft";

const clientId = "aabbccdd-1234-4321-8123-aabbccddeeff";
const clientSecret = "mock-secret+&=";
const redirectUri = "http://127.0.0.1:3210/api/microsoft/callback";
const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const code = "mock-code+&=";
const javaId = "aabbccdd123443218123aabbccddeeff";
const originalClientId = process.env.MICROSOFT_CLIENT_ID;
const originalClientSecret = process.env.MICROSOFT_CLIENT_SECRET;

beforeEach(() => {
  process.env.MICROSOFT_CLIENT_ID = clientId;
  process.env.MICROSOFT_CLIENT_SECRET = clientSecret;
});

afterEach(() => {
  if (originalClientId === undefined) delete process.env.MICROSOFT_CLIENT_ID;
  else process.env.MICROSOFT_CLIENT_ID = originalClientId;
  if (originalClientSecret === undefined) delete process.env.MICROSOFT_CLIENT_SECRET;
  else process.env.MICROSOFT_CLIENT_SECRET = originalClientSecret;
});

function mockFetch(...responses: Response[]) {
  const mocked = Object.assign(async () => {
    const response = responses.shift();
    if (!response) throw new Error("Unexpected fetch in Microsoft OAuth test");
    return response;
  }, {preconnect: fetch.preconnect});
  return spyOn(globalThis, "fetch").mockImplementation(mocked);
}

function tokenResponses() {
  return [
    Response.json({ access_token: "mock-microsoft" }),
    Response.json({ Token: "mock-xbox-user" }),
    Response.json({ Token: "mock-xsts", DisplayClaims: { xui: [{ uhs: "1234567890" }] } }),
    Response.json({ access_token: "mock-minecraft" }),
  ];
}

test("enables Microsoft sign-in only when the server registration is configured", async () => {
  using fetch = mockFetch();
  expect(microsoftEnabled()).toBe(true);

  process.env.MICROSOFT_CLIENT_ID = "wrong-id";
  expect(microsoftEnabled()).toBe(false);
  process.env.MICROSOFT_CLIENT_ID = clientId;
  delete process.env.MICROSOFT_CLIENT_SECRET;
  expect(microsoftEnabled()).toBe(false);
  expect(() => microsoftUrl(redirectUri, "state", verifier)).toThrow("MICROSOFT_CLIENT_SECRET");
  await expect(microsoftProfile(redirectUri, code, verifier)).rejects.toThrow("MICROSOFT_CLIENT_SECRET");
  expect(fetch).not.toHaveBeenCalled();
});

test("authorizes personal accounts with the RFC 7636 S256 challenge", () => {
  const state = "opaque+state&=";
  const url = new URL(microsoftUrl(redirectUri, state, verifier));

  expect(url.origin + url.pathname).toBe("https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    client_id: clientId,
    response_type: "code",
    response_mode: "query",
    redirect_uri: redirectUri,
    scope: "XboxLive.signin",
    state,
    code_challenge_method: "S256",
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
  });
  expect(url.href).not.toContain(verifier);
});

test("rejects invalid callback inputs before sending a request", async () => {
  using fetch = mockFetch();
  expect(() => microsoftUrl(redirectUri, "", verifier)).toThrow("state");
  expect(() => microsoftUrl("http://mediachat.example/callback", "state", verifier)).toThrow("redirect URI");
  expect(() => microsoftUrl(redirectUri, "state", "too short")).toThrow("PKCE verifier");
  await expect(microsoftProfile(redirectUri, "", verifier)).rejects.toThrow("код авторизации");
  await expect(microsoftProfile(redirectUri, code, `${verifier}=`)).rejects.toThrow("PKCE verifier");
  expect(fetch).not.toHaveBeenCalled();
});

test("uses the complete Xbox and Minecraft chain and returns the normalized Java profile", async () => {
  using fetch = mockFetch(
    ...tokenResponses(),
    Response.json({ items: [{ name: "product_minecraft" }] }),
    Response.json({ id: "AABBCCDD-1234-4321-8123-AABBCCDDEEFF", name: "JavaPlayer", ignored: true }),
  );

  await expect(microsoftProfile(redirectUri, code, verifier)).resolves.toEqual({ id: javaId, name: "JavaPlayer" });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    "https://login.microsoftonline.com/consumers/oauth2/v2.0/token",
    "https://user.auth.xboxlive.com/user/authenticate",
    "https://xsts.auth.xboxlive.com/xsts/authorize",
    "https://api.minecraftservices.com/authentication/login_with_xbox",
    "https://api.minecraftservices.com/entitlements/mcstore",
    "https://api.minecraftservices.com/minecraft/profile",
  ]);
  const requests = fetch.mock.calls.map(([, request]) => request);
  const [oauth, xbox, xsts, minecraft, entitlements, profile] = requests;
  expect(Object.fromEntries(new URLSearchParams(String(oauth?.body)))).toEqual({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
    scope: "XboxLive.signin",
  });
  expect(JSON.parse(String(xbox?.body))).toEqual({
    Properties: { AuthMethod: "RPS", SiteName: "user.auth.xboxlive.com", RpsTicket: "d=mock-microsoft" },
    RelyingParty: "http://auth.xboxlive.com",
    TokenType: "JWT",
  });
  expect(JSON.parse(String(xsts?.body))).toEqual({
    Properties: { SandboxId: "RETAIL", UserTokens: ["mock-xbox-user"] },
    RelyingParty: "rp://api.minecraftservices.com/",
    TokenType: "JWT",
  });
  expect(JSON.parse(String(minecraft?.body))).toEqual({ identityToken: "XBL3.0 x=1234567890;mock-xsts" });
  expect(new Headers(oauth?.headers).get("content-type")).toBe("application/x-www-form-urlencoded");
  for (const request of [xbox, xsts]) {
    expect(new Headers(request?.headers).get("x-xbl-contract-version")).toBe("1");
  }
  for (const request of [entitlements, profile]) {
    expect(new Headers(request?.headers).get("authorization")).toBe("Bearer mock-minecraft");
    expect(request?.body).toBeUndefined();
  }
  expect(requests.map((request) => request?.method ?? "GET")).toEqual(["POST", "POST", "POST", "POST", "GET", "GET"]);
  for (const request of requests) {
    expect(request?.redirect).toBe("error");
    expect(request?.signal).toBeInstanceOf(AbortSignal);
  }
});

test.each([
  { items: [] },
  { items: [{ name: "product_game_pass_ultimate" }, { name: "game_minecraft_bedrock" }] },
])("requires an explicit Java entitlement for %j", async (entitlements) => {
  using fetch = mockFetch(...tokenResponses(), Response.json(entitlements));
  await expect(microsoftProfile(redirectUri, code, verifier)).rejects.toThrow("не подтвердил право на Minecraft Java Edition");
  expect(fetch).toHaveBeenCalledTimes(5);
});

test("rejects a malformed entitlement list", async () => {
  using fetch = mockFetch(...tokenResponses(), Response.json({ items: [null] }));
  await expect(microsoftProfile(redirectUri, code, verifier)).rejects.toThrow("некорректный список прав");
  expect(fetch).toHaveBeenCalledTimes(5);
});

test("reports an uncreated Minecraft Java profile after checking the game entitlement", async () => {
  using fetch = mockFetch(
    ...tokenResponses(),
    Response.json({ items: [{ name: "game_minecraft" }] }),
    new Response(null, { status: 404 }),
  );
  await expect(microsoftProfile(redirectUri, code, verifier)).rejects.toThrow("Создайте игровой профиль Java Edition");
  expect(fetch).toHaveBeenCalledTimes(6);
});

test("rejects a malformed Minecraft UUID", async () => {
  using fetch = mockFetch(
    ...tokenResponses(),
    Response.json({ items: [{ name: "game_minecraft" }] }),
    Response.json({ id: `-${javaId}`, name: "JavaPlayer" }),
  );
  await expect(microsoftProfile(redirectUri, code, verifier)).rejects.toThrow("некорректный профиль");
  expect(fetch).toHaveBeenCalledTimes(6);
});

test("reports Minecraft app authorization failure without surfacing provider text", async () => {
  using fetch = mockFetch(...tokenResponses().slice(0, 3), Response.json({ errorMessage: clientSecret }, { status: 403 }));
  const error = await microsoftProfile(redirectUri, code, verifier).catch((failure: unknown) => String(failure));
  expect(error).toBe("Error: Вход Minecraft Services отклонил запрос (HTTP 403). Проверьте одобрение Application (client) ID для Minecraft Java Game Service API.");
  expect(fetch).toHaveBeenCalledTimes(4);
});

test("stops on an Xbox XSTS rejection", async () => {
  using fetch = mockFetch(...tokenResponses().slice(0, 2), new Response(null, { status: 401 }));
  await expect(microsoftProfile(redirectUri, code, verifier)).rejects.toThrow("Xbox XSTS отклонил запрос (HTTP 401)");
  expect(fetch).toHaveBeenCalledTimes(3);
});

test("rejects invalid provider JSON without surfacing the body", async () => {
  using fetch = mockFetch(new Response(clientSecret));
  const error = await microsoftProfile(redirectUri, code, verifier).catch((failure: unknown) => String(failure));
  expect(error).toBe("Error: Microsoft OAuth вернул некорректный JSON.");
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("reports network errors without surfacing the underlying exception", async () => {
  using fetch = spyOn(globalThis, "fetch").mockRejectedValue(new Error(clientSecret));
  const error = await microsoftProfile(redirectUri, code, verifier).catch((failure: unknown) => String(failure));
  expect(error).toBe("Error: Сбой запроса к Microsoft OAuth.");
  expect(fetch).toHaveBeenCalledTimes(1);
});
