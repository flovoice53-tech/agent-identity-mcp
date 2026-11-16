// Hosted mode: the same tools as the npm package, served over MCP's
// Streamable HTTP transport, so an agent can connect with just a URL and
// either an API key or an OAuth sign-in — no local Node or npx. Runs on the sms-florin box behind nginx
// (api.flo-voice1.com/mcp), not as part of the npm package's entry point.
//
// Unlike the local server, this one is shared by every caller, which
// changes three things:
// - Every tool needs a valid sms-florin API key or OAuth access token,
//   including the free email ones. All calls to receivemail.dev leave from this box's single IP, so
//   without a per-key limit here one caller could spend receivemail's
//   per-IP budget for everyone.
// - Mailbox secrets are kept per caller, never in one shared map.
// - wait_for_test_sms is capped below nginx's proxy read timeout.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SmsFlorinClient, SmsFlorinError } from "sms-florin";
import { API_KEY_URL, type MailboxSecrets, RateLimitError, SIGNUP_URL, VERSION, buildServer } from "./tools.js";
import { PersistentUsageStoreRegistry } from "@sms-florin/mcpmeter";

// Paid mode (PAID_MODE=1): the endpoint sold on mcprush.com. It sits behind
// mcprush's gateway, which adds its own token (x-mcprush-token) and passes the
// buyer's sms-florin key as X-Env-SMS-FLORIN-API-KEY. Mailboxes are created with
// our own receivemail Pro key (24h mailboxes, `otp` field), limits are higher.
const PAID_MODE = process.env.PAID_MODE === "1";
const MCPRUSH_TOKEN = process.env.MCPRUSH_TOKEN ?? "";
const RECEIVEMAIL_PRO_KEY = process.env.RECEIVEMAIL_PRO_KEY ?? "";
if (PAID_MODE && (MCPRUSH_TOKEN.length < 16 || !RECEIVEMAIL_PRO_KEY)) {
  console.error("PAID_MODE needs MCPRUSH_TOKEN (16+ chars) and RECEIVEMAIL_PRO_KEY");
  process.exit(1);
}
const PORT = Number(process.env.PORT ?? (PAID_MODE ? 3903 : 3902));
// Calls the sms-florin app over loopback: the public hostname is behind
// Cloudflare, whose bot protection challenges non-browser clients.
const SMS_FLORIN_BASE_URL = process.env.SMS_FLORIN_BASE_URL ?? "http://127.0.0.1:3000";
const RECEIVEMAIL_BASE_URL = process.env.RECEIVEMAIL_BASE_URL ?? "https://receivemail.dev";
// This server is an OAuth protected resource (RFC 9728); sms-florin is the
// authorization server, with its endpoints on the same api host.
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL ?? "https://api.flo-voice1.com";
const RESOURCE_URL = `${PUBLIC_BASE_URL}/mcp`;
const RESOURCE_METADATA_URL = `${PUBLIC_BASE_URL}/.well-known/oauth-protected-resource`;
// sms-florin's OAuth access tokens; anything else is treated as an API key.
const OAUTH_TOKEN_PREFIX = "sfo_at_";

const MAX_BODY_BYTES = 256 * 1024;
// nginx allows 150s on this route; leave headroom for the response.
const MAX_WAIT_MS = 110_000;
const REQUESTS_PER_KEY_PER_MINUTE = PAID_MODE ? 300 : 60;
// Checked before the key is: otherwise a stream of made-up keys, each in
// its own bucket, would turn into one upstream key check apiece.
const REQUESTS_PER_IP_PER_MINUTE = PAID_MODE ? 1200 : 120;
// A wait_for_test_sms call holds its request open for up to MAX_WAIT_MS and
// polls sms-florin throughout, so a key could otherwise stack dozens of them.
const MAX_IN_FLIGHT_PER_KEY = PAID_MODE ? 15 : 5;
const MIN_POLL_INTERVAL_MS = 3_000;
// receivemail allows 20 creates/minute per IP, and every hosted caller
// shares this box's IP.
const MAILBOXES_PER_KEY_PER_MINUTE = PAID_MODE ? 20 : 5;
const KEY_CHECK_TTL_MS = 10 * 60 * 1000;
// OAuth tokens can be revoked by the user, so they're re-checked sooner,
// and never trusted past their own expiry.
const OAUTH_CHECK_TTL_MS = 60 * 1000;
const MAX_TTL_MINUTES = PAID_MODE ? 1440 : 60;
const MAILBOX_SECRET_TTL_MS = (MAX_TTL_MINUTES + 5) * 60 * 1000;

const MINUTE_MS = 60 * 1000;

// Kept outside the app directory on purpose: deploys rsync --delete into
// the app directory, which would wipe the counts on every release.
const USAGE_FILE = process.env.USAGE_FILE ?? join(homedir(), ".agent-identity-mcp", PAID_MODE ? "usage-paid.json" : "usage.json");
const USAGE_SAVE_INTERVAL_MS = 60 * 1000;
// Only hashed keys ever reach the file — never the API key itself.
const usage = new PersistentUsageStoreRegistry(USAGE_FILE);

function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

// Fixed-window counters, in memory: a restart only resets them, and the
// upstream limits (sms-florin per account, receivemail per IP and per day)
// still hold.
const counters = new Map<string, { windowStart: number; count: number }>();
function allow(bucket: string, max: number): boolean {
  const now = Date.now();
  const entry = counters.get(bucket);
  if (!entry || now - entry.windowStart >= MINUTE_MS) {
    counters.set(bucket, { windowStart: now, count: 1 });
    return true;
  }
  if (entry.count >= max) return false;
  entry.count += 1;
  return true;
}

// A credential is checked against sms-florin once, then trusted for a
// while — otherwise every tool call would cost an extra upstream request.
//
// Returns the caller's identity: the bucket that rate limits, mailbox
// secrets and usage counts are kept under. For an API key that's the key's
// hash, as before. An OAuth access token is replaced every hour by a
// refresh, so it maps to its account instead, and the state survives.
const verifiedCredentials = new Map<string, { identity: string; validUntil: number }>();
async function verifyCredential(token: string, client: SmsFlorinClient): Promise<string | null> {
  const tokenHash = hashKey(token);
  const cached = verifiedCredentials.get(tokenHash);
  if (cached && Date.now() < cached.validUntil) return cached.identity;

  if (token.startsWith(OAUTH_TOKEN_PREFIX)) {
    const res = await fetch(`${SMS_FLORIN_BASE_URL}/api/oauth/token-info`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (res.status === 401) return null;
    if (!res.ok) throw new Error(`token-info answered ${res.status}`);
    const info = (await res.json()) as { sub?: unknown; exp?: unknown };
    if (typeof info.sub !== "string" || typeof info.exp !== "number") throw new Error("token-info: unexpected response");
    const identity = hashKey(`oauth-user:${info.sub}`);
    verifiedCredentials.set(tokenHash, {
      identity,
      validUntil: Math.min(info.exp * 1000, Date.now() + OAUTH_CHECK_TTL_MS),
    });
    return identity;
  }

  try {
    await client.listServices();
  } catch (error) {
    if (error instanceof SmsFlorinError && error.status === 401) return null;
    throw error;
  }
  verifiedCredentials.set(tokenHash, { identity: tokenHash, validUntil: Date.now() + KEY_CHECK_TTL_MS });
  return tokenHash;
}

// Mailbox secrets per API key hash. Each entry remembers when it was created
// so expired mailboxes don't pile up for the life of the process.
const secretsByKey = new Map<string, { secrets: Map<string, string>; createdAt: Map<string, number> }>();
function mailboxSecretsFor(keyHash: string): MailboxSecrets {
  let owner = secretsByKey.get(keyHash);
  if (!owner) {
    owner = { secrets: new Map(), createdAt: new Map() };
    secretsByKey.set(keyHash, owner);
  }
  const { secrets, createdAt } = owner;
  // Record creation times as the tools write secrets in.
  return {
    get: (address) => secrets.get(address),
    set: (address, secret) => {
      secrets.set(address, secret);
      createdAt.set(address, Date.now());
    },
  };
}

function sweep() {
  const now = Date.now();
  for (const [bucket, entry] of counters) {
    if (now - entry.windowStart >= MINUTE_MS) counters.delete(bucket);
  }
  for (const [tokenHash, entry] of verifiedCredentials) {
    if (now >= entry.validUntil) verifiedCredentials.delete(tokenHash);
  }
  for (const [keyHash, owner] of secretsByKey) {
    for (const [address, createdAt] of owner.createdAt) {
      if (now - createdAt >= MAILBOX_SECRET_TTL_MS) {
        owner.createdAt.delete(address);
        owner.secrets.delete(address);
      }
    }
    if (owner.secrets.size === 0) secretsByKey.delete(keyHash);
  }
  usage.prune();
}
setInterval(sweep, MINUTE_MS).unref();
setInterval(() => void usage.save(), USAGE_SAVE_INTERVAL_MS).unref();

const inFlight = new Map<string, number>();

// nginx sets X-Real-IP from the TCP peer, and this server only listens on
// loopback, so the header can't come from anyone but nginx.
function clientIp(req: IncomingMessage): string {
  const realIp = req.headers["x-real-ip"];
  return (typeof realIp === "string" && realIp) || req.socket.remoteAddress || "unknown";
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

// JSON-RPC shaped so MCP clients surface the message instead of a bare status.
function sendRpcError(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}) {
  res
    .writeHead(status, { "content-type": "application/json", ...headers })
    .end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message }, id: null }));
}

// The WWW-Authenticate header is how an MCP client finds out it can sign
// in: it points at the protected-resource metadata, which names the
// authorization server.
function sendUnauthorized(res: ServerResponse, message: string, invalidToken: boolean) {
  const challenge = `Bearer resource_metadata="${RESOURCE_METADATA_URL}"${invalidToken ? ', error="invalid_token"' : ""}`;
  sendRpcError(res, 401, message, { "www-authenticate": challenge });
}

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, OPTIONS",
  "access-control-allow-headers": "Authorization, Content-Type, MCP-Protocol-Version",
};

function sendResourceMetadata(req: IncomingMessage, res: ServerResponse) {
  if (req.method === "OPTIONS") {
    res.writeHead(204, CORS_HEADERS).end();
    return;
  }
  res.writeHead(200, { "content-type": "application/json", "cache-control": "public, max-age=3600", ...CORS_HEADERS }).end(
    JSON.stringify({
      resource: RESOURCE_URL,
      authorization_servers: [PUBLIC_BASE_URL],
      scopes_supported: ["mcp"],
      bearer_methods_supported: ["header"],
      resource_name: "agent-identity-mcp",
      resource_documentation: API_KEY_URL,
    }),
  );
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error("body too large");
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function bearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) return undefined;
  const token = header.slice("Bearer ".length).trim();
  return token.length > 0 && token.length <= 200 ? token : undefined;
}

// mcprush's gateway token, compared in constant time.
function hasMcprushToken(req: IncomingMessage): boolean {
  const given = req.headers["x-mcprush-token"];
  if (typeof given !== "string" || given.length !== MCPRUSH_TOKEN.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(MCPRUSH_TOKEN));
}

// The buyer's own sms-florin key, declared on the listing as SMS_FLORIN_API_KEY.
function buyerKey(req: IncomingMessage): string | undefined {
  const value = req.headers["x-env-sms-florin-api-key"];
  const key = typeof value === "string" ? value.trim() : "";
  return key.length > 0 && key.length <= 200 ? key : undefined;
}

// One stable id per installation, set by the gateway (nothing identifies the
// buyer). Without a buyer sms-florin key it is the bucket for limits, mailbox
// secrets and usage.
function installId(req: IncomingMessage): string {
  const value = req.headers["x-mcprush-install"];
  return typeof value === "string" && value.length > 0 ? value.slice(0, 100) : "anon";
}

const NO_BUYER_KEY_MESSAGE =
  `Phone and SMS tools need your own sms-florin API key. Create one at ${API_KEY_URL} and add it as SMS_FLORIN_API_KEY under Variables for this install. The email and verification-code tools work without it.`;

const NO_KEY_MESSAGE = [
  "This hosted server needs the user to sign in (OAuth) or an sms-florin API key, sent as \"Authorization: Bearer <key>\". To use a key, please tell the user:",
  `1. Create a free account at ${SIGNUP_URL}`,
  `2. Create an API key at ${API_KEY_URL} and add it to this MCP server's connection settings.`,
  "The email tools are free with any valid key; renting a phone number needs account balance.",
].join("\n");

async function handleMcp(req: IncomingMessage, res: ServerResponse) {
  // Stateless: every request is a complete JSON-RPC exchange, so there is no
  // session to resume with GET or end with DELETE.
  if (req.method !== "POST") {
    res.writeHead(405, { allow: "POST" }).end();
    return;
  }

  if (!allow(`ip:${clientIp(req)}`, REQUESTS_PER_IP_PER_MINUTE)) {
    return sendRpcError(res, 429, "Rate limited — too many requests, try again in a minute.");
  }
  if (PAID_MODE && !hasMcprushToken(req)) {
    return sendRpcError(res, 401, "Missing or invalid gateway token.");
  }
  const apiKey = PAID_MODE ? buyerKey(req) : bearerToken(req);

  let body: unknown;
  let keyHash: string | null;
  let client: SmsFlorinClient;
  let release = () => {};
  let buyerKeyMissing = false;
  if (!apiKey) {
    if (!PAID_MODE) return sendUnauthorized(res, NO_KEY_MESSAGE, false);
    // No buyer sms-florin key: email and OTP tools work (our own receivemail
    // key); phone tools answer with NO_BUYER_KEY_MESSAGE.
    keyHash = hashKey(`install:${installId(req)}`);
    client = new SmsFlorinClient("none", { baseUrl: SMS_FLORIN_BASE_URL });
    if (!allow(`req:${keyHash}`, REQUESTS_PER_KEY_PER_MINUTE)) {
      return sendRpcError(res, 429, "Rate limited — too many requests, try again in a minute.");
    }
    try {
      body = await readJsonBody(req);
    } catch {
      return sendRpcError(res, 400, "Request body must be JSON, at most 256 KB.");
    }
    buyerKeyMissing = true;
  } else {
    client = new SmsFlorinClient(apiKey, {
      baseUrl: SMS_FLORIN_BASE_URL,
      userAgent: `agent-identity-mcp-hosted/${VERSION}${PAID_MODE ? "-paid" : ""}`,
    });
    try {
      keyHash = await verifyCredential(apiKey, client);
    } catch (error) {
      console.error("credential check failed:", error);
      return sendRpcError(res, 503, "Could not verify the credentials right now, try again shortly.");
    }
    if (!keyHash) {
      const message = apiKey.startsWith(OAUTH_TOKEN_PREFIX)
        ? "The access token is expired or revoked. Sign in again."
        : `The API key was rejected. Create a new one at ${API_KEY_URL}.`;
      return PAID_MODE ? sendRpcError(res, 401, message) : sendUnauthorized(res, message, true);
    }
    if (!allow(`req:${keyHash}`, REQUESTS_PER_KEY_PER_MINUTE)) {
      return sendRpcError(res, 429, "Rate limited — too many requests for this API key, try again in a minute.");
    }
    const running = inFlight.get(keyHash) ?? 0;
    if (running >= MAX_IN_FLIGHT_PER_KEY) {
      return sendRpcError(res, 429, "Too many requests in progress for this API key — wait for one to finish.");
    }
    inFlight.set(keyHash, running + 1);
    const id = keyHash;
    let released = false;
    release = () => {
      if (released) return;
      released = true;
      const left = (inFlight.get(id) ?? 1) - 1;
      if (left <= 0) inFlight.delete(id);
      else inFlight.set(id, left);
    };
    // "close" fires once the response is done or the client goes away,
    // whichever path this request takes below.
    res.on("close", release);
    try {
      body = await readJsonBody(req);
    } catch {
      return sendRpcError(res, 400, "Request body must be JSON, at most 256 KB.");
    }
  }
  const callerHash: string = keyHash;

  const server = buildServer({
    getSmsClient: () => {
      if (buyerKeyMissing) throw new Error(NO_BUYER_KEY_MESSAGE);
      return client;
    },
    siteBaseUrl: SMS_FLORIN_BASE_URL,
    mailboxSecrets: mailboxSecretsFor(callerHash),
    receivemailBaseUrl: RECEIVEMAIL_BASE_URL,
    receivemailToken: PAID_MODE ? RECEIVEMAIL_PRO_KEY : undefined,
    maxTtlMinutes: MAX_TTL_MINUTES,
    includeOtpTool: PAID_MODE,
    maxWaitMs: MAX_WAIT_MS,
    minIntervalMs: MIN_POLL_INTERVAL_MS,
    beforeCreateMailbox: () => {
      if (!allow(`mailbox:${callerHash}`, MAILBOXES_PER_KEY_PER_MINUTE)) {
        throw new RateLimitError("Too many test mailboxes created in the last minute for this API key, try again shortly.");
      }
    },
    // Scoped to this key's hash, so a caller only ever sees its own counts.
    logUsage: (toolName, opts) => usage.record(callerHash, toolName, opts),
    getClient: () => String(req.headers["user-agent"] ?? "").split(/[\s/]/)[0].slice(0, 40) || undefined,
    getUsageStats: () => usage.for(callerHash).stats(),
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

const httpServer = createServer((req, res) => {
  const path = (req.url ?? "/").split("?")[0];
  const handler =
    path === "/mcp"
      ? handleMcp(req, res)
      : path === "/mcp/health"
        ? Promise.resolve(sendJson(res, 200, { ok: true, version: VERSION }))
        : path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp"
          ? Promise.resolve(sendResourceMetadata(req, res))
        : Promise.resolve(sendJson(res, 404, { error: "not found" }));
  handler.catch((error) => {
    // Never echo the error: it can carry upstream detail. Log it here instead.
    console.error("request failed:", error);
    if (!res.headersSent) sendRpcError(res, 500, "Internal error.");
    else res.end();
  });
});

// Flush pending counts on a PM2 restart/stop instead of losing up to a
// minute of them.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void usage.save().finally(() => process.exit(0));
  });
}

await usage.load();
httpServer.listen(PORT, "127.0.0.1", () => {
  console.log(`agent-identity-mcp hosted server listening on 127.0.0.1:${PORT}`);
});
