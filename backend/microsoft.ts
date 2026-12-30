import { createHash } from "node:crypto";
import { outboundFetch } from "./outbound-proxy";

const oauthBase = "https://login.microsoftonline.com/consumers/oauth2/v2.0";
const xboxUserUrl = "https://user.auth.xboxlive.com/user/authenticate";
const xboxXstsUrl = "https://xsts.auth.xboxlive.com/xsts/authorize";
const minecraftBase = "https://api.minecraftservices.com";
const scope = "XboxLive.signin";
const uuid = /^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const javaEntitlements = new Set(["game_minecraft", "product_minecraft"]);
export type MinecraftProfile = { id: string; name: string };
export type MicrosoftDevice = { deviceCode: string; userCode: string; verificationUrl: string; expiresIn: number; interval: number };

function config() {
  const clientId = process.env.MICROSOFT_CLIENT_ID?.trim();
  const clientSecret = process.env.MICROSOFT_CLIENT_SECRET;
  if (clientId && uuid.test(clientId) && clientId.length === 36 && clientSecret?.trim()) {
    return { clientId, clientSecret };
  }
  return undefined;
}

function requireConfig() {
  const settings = config();
  if (!settings) {
    throw new Error("Вход Microsoft отключен. Задайте MICROSOFT_CLIENT_ID (UUID) и MICROSOFT_CLIENT_SECRET.");
  }
  return settings;
}

function validateCallback(redirectUri: string, verifier: string) {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
    throw new Error("Некорректный PKCE verifier Microsoft.");
  }

  const url = URL.parse(redirectUri);
  const loopback = url?.hostname === "127.0.0.1" || url?.hostname === "localhost" || url?.hostname === "[::1]";
  if (!url || url.username || url.password || redirectUri.includes("#") ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))) {
    throw new Error("Для redirect URI Microsoft используйте HTTPS или локальный HTTP без фрагмента и учетных данных.");
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function token(value: unknown, service: string): string {
  if (typeof value !== "string" || !/^[\x21-\x7e]+$/.test(value)) {
    throw new Error(`${service} вернул некорректный токен.`);
  }
  return value;
}

async function requestObject(
  url: string,
  service: string,
  request: RequestInit,
  statusHints: Record<number, string> = {},
): Promise<Record<string, unknown>> {
  const signal = AbortSignal.timeout(10_000);
  let response: Response;
  try {
    response = await outboundFetch("microsoft", url, { ...request, signal });
  } catch {
    throw new Error(signal.aborted ? `${service} не ответил вовремя.` : `Сбой запроса к ${service}.`);
  }

  if (!response.ok) {
    const hint = statusHints[response.status];
    throw new Error(`${service} отклонил запрос (HTTP ${response.status}).${hint ? ` ${hint}` : ""}`);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error(signal.aborted ? `${service} не ответил вовремя.` : `${service} вернул некорректный JSON.`);
  }
  const result = object(payload);
  if (!result) throw new Error(`${service} вернул некорректный ответ.`);
  return result;
}

function jsonPost(body: object, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", ...headers },
    body: JSON.stringify(body),
  };
}

export function microsoftEnabled(): boolean {
  return config() !== undefined;
}

export function microsoftUrl(redirectUri: string, state: string, verifier: string, selectAccount = false): string {
  const { clientId } = requireConfig();
  validateCallback(redirectUri, verifier);
  if (!state.trim()) throw new Error("Отсутствует OAuth state Microsoft.");

  const url = new URL(`${oauthBase}/authorize`);
  url.search = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    response_mode: "query",
    redirect_uri: redirectUri,
    scope,
    state,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  }).toString();
  if (selectAccount) url.searchParams.set("prompt", "select_account");
  return url.href;
}

export async function microsoftProfile(redirectUri: string, code: string, verifier: string): Promise<MinecraftProfile> {
  const { clientId, clientSecret } = requireConfig();
  validateCallback(redirectUri, verifier);
  if (!code.trim()) throw new Error("Отсутствует код авторизации Microsoft.");

  const microsoft = await requestObject(`${oauthBase}/token`, "Microsoft OAuth", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      scope,
    }),
  }, { 400: "Начните вход заново. Если ошибка повторится, проверьте настройки приложения и redirect URI." });
  return minecraftProfile(token(microsoft.access_token, "Microsoft OAuth"));
}

export async function microsoftDeviceStart(): Promise<MicrosoftDevice> {
  const {clientId}=requireConfig();
  const {device_code,user_code,verification_uri,expires_in,interval}=await requestObject(`${oauthBase}/devicecode`,"Microsoft",{
    method:"POST",
    body:new URLSearchParams({client_id:clientId,scope}),
  });
  const url=typeof verification_uri==="string"?URL.parse(verification_uri):null;
  if(typeof device_code!=="string"||device_code.length>4096||!device_code||typeof user_code!=="string"||!/^[A-Z\d-]{4,24}$/.test(user_code)||
    !url||url.protocol!=="https:"||url.username||url.password||url.port||url.search||url.hash||
    !["www.microsoft.com","microsoft.com"].includes(url.hostname)||!["/link","/devicelogin"].includes(url.pathname)||
    typeof expires_in!=="number"||!Number.isInteger(expires_in)||expires_in<5||expires_in>1800||
    typeof interval!=="number"||!Number.isInteger(interval)||interval<1||interval>60){
    throw new Error("Microsoft вернул некорректный запрос для входа по коду.");
  }
  return {deviceCode:device_code,userCode:user_code,verificationUrl:url.href,expiresIn:expires_in,interval};
}

export async function microsoftDevicePoll(deviceCode: string): Promise<MinecraftProfile | "pending" | "slow_down"> {
  const {clientId}=requireConfig();
  let response:Response;
  try{
    response=await outboundFetch("microsoft",`${oauthBase}/token`,{
      method:"POST",signal:AbortSignal.timeout(10_000),
      body:new URLSearchParams({client_id:clientId,grant_type:"urn:ietf:params:oauth:grant-type:device_code",device_code:deviceCode}),
    });
  }catch{throw new Error("Microsoft недоступен. Повторите вход по коду.");}
  const result=object(await response.json().catch(()=>null));
  if(response.ok)return minecraftProfile(token(result?.access_token,"Microsoft OAuth"));
  if(result?.error==="authorization_pending")return "pending";
  if(result?.error==="slow_down"||response.status===429)return "slow_down";
  if(result?.error==="authorization_declined"||result?.error==="access_denied")throw new Error("Доступ Microsoft не разрешен.");
  if(result?.error==="expired_token"||result?.error==="bad_verification_code")throw new Error("Код Microsoft истек. Запросите новый.");
  throw new Error(`Microsoft отклонил вход по коду (HTTP ${response.status}).`);
}

async function minecraftProfile(accessToken: string): Promise<MinecraftProfile> {
  const xboxHeaders = { "x-xbl-contract-version": "1" };
  const xboxUser = await requestObject(xboxUserUrl, "Xbox Live", jsonPost({
    Properties: {
      AuthMethod: "RPS",
      SiteName: "user.auth.xboxlive.com",
      RpsTicket: `d=${accessToken}`,
    },
    RelyingParty: "http://auth.xboxlive.com",
    TokenType: "JWT",
  }, xboxHeaders));

  const xsts = await requestObject(xboxXstsUrl, "Xbox XSTS", jsonPost({
    Properties: { SandboxId: "RETAIL", UserTokens: [token(xboxUser.Token, "Xbox Live")] },
    RelyingParty: "rp://api.minecraftservices.com/",
    TokenType: "JWT",
  }, xboxHeaders), { 401: "Проверьте профиль Xbox и ограничения учетной записи в Xbox." });

  const claims = object(xsts.DisplayClaims)?.xui;
  const userHash = Array.isArray(claims) ? object(claims[0])?.uhs : undefined;
  if (typeof userHash !== "string" || !/^[0-9]+$/.test(userHash)) {
    throw new Error("Xbox XSTS вернул некорректный идентификатор пользователя.");
  }

  const minecraft = await requestObject(`${minecraftBase}/authentication/login_with_xbox`, "Вход Minecraft Services", jsonPost({
    identityToken: `XBL3.0 x=${userHash};${token(xsts.Token, "Xbox XSTS")}`,
  }), { 403: "Проверьте одобрение Application (client) ID для Minecraft Java Game Service API." });

  const minecraftRequest = {
    headers: { authorization: `Bearer ${token(minecraft.access_token, "Minecraft Services")}`, accept: "application/json" },
  };
  const { items } = await requestObject(`${minecraftBase}/entitlements/mcstore`, "Проверка прав Minecraft Java", minecraftRequest);
  if (!Array.isArray(items) || items.some((item) => typeof object(item)?.name !== "string")) {
    throw new Error("Minecraft Services вернул некорректный список прав.");
  }
  if (!items.some((item) => javaEntitlements.has(item.name))) {
    throw new Error("Minecraft Services не подтвердил право на Minecraft Java Edition для этой учетной записи.");
  }

  const { id, name } = await requestObject(`${minecraftBase}/minecraft/profile`, "Профиль Minecraft Java", minecraftRequest, {
    404: "Создайте игровой профиль Java Edition в официальном Minecraft Launcher.",
  });
  if (typeof id !== "string" || !uuid.test(id) || typeof name !== "string" || !name.trim()) {
    throw new Error("Minecraft Services вернул некорректный профиль Java Edition.");
  }
  return { id: id.replaceAll("-", "").toLowerCase(), name: name.trim() };
}
