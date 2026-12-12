import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SmsFlorinClient, SmsFlorinError } from "sms-florin";
import { z } from "zod";
import type { UsageStats } from "@sms-florin/mcpmeter";

export const VERSION = "0.1.8";
export const SIGNUP_URL = "https://flo-voice1.com/register";
export const API_KEY_URL = "https://flo-voice1.com/api-access";
export const TOP_UP_URL = "https://flo-voice1.com/topup";

export class ReceivemailError extends Error {}
export class ConfigError extends Error {}
export class RateLimitError extends Error {}

// Per-mailbox secrets returned at creation time, kept so a caller doesn't
// have to pass the secret back on every read. Scoped to one owner: locally
// that's the single user running the process; on the hosted server it's one
// API key, so one caller can never read another caller's mailbox by address.
export interface MailboxSecrets {
  get(address: string): string | undefined;
  set(address: string, secret: string): void;
}

export interface ToolDeps {
  getSmsClient: () => SmsFlorinClient;
  // sms-florin's own site, for the eSIM tools (public endpoints, no key).
  siteBaseUrl: string;
  mailboxSecrets: MailboxSecrets;
  receivemailBaseUrl: string;
  // Admin-only token, never set on the hosted server.
  receivemailToken?: string;
  // Throws RateLimitError when the caller may not create another mailbox.
  beforeCreateMailbox?: () => void;
  // Upper bound on how long wait_for_test_sms may block. The hosted server
  // lowers it to stay inside its proxy's read timeout.
  maxWaitMs?: number;
  // Lower bound on wait_for_test_sms's poll interval.
  minIntervalMs?: number;
  // Longest mailbox lifetime a caller may ask for. Free: 60. The paid
  // endpoint raises it (receivemail Pro mailboxes live up to 24h).
  maxTtlMinutes?: number;
  // Paid endpoint only: adds get_otp_code (relies on receivemail's Pro `otp`
  // field, so receivemailToken must be a Pro key).
  includeOtpTool?: boolean;
  // Called once per tool call (failures flagged with error: true), for usage metering. Omitted ->
  // no logging and get_usage_stats is not registered.
  logUsage?: (toolName: string, opts?: { client?: string; durationMs?: number; error?: boolean }) => void;
  // Name of whoever is calling (MCP client name, user agent), if known.
  getClient?: () => string | undefined;
  // Returns the caller's own usage so far. Omitted -> get_usage_stats is
  // not registered (keeps the tool list identical to pre-metering versions
  // for any deployment that doesn't wire this in).
  getUsageStats?: () => UsageStats;
}

async function createTestMailbox(deps: ToolDeps, ttlMinutes: number) {
  deps.beforeCreateMailbox?.();
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (deps.receivemailToken) headers.authorization = `Bearer ${deps.receivemailToken}`;

  const res = await fetch(`${deps.receivemailBaseUrl}/mailboxes`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ttlMinutes }),
  });
  if (!res.ok) {
    // Only the `error` field: the 429 body also carries the `upgrade` sales line.
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new ReceivemailError(`Failed to create mailbox: ${res.status} ${body?.error ?? ""}`.trim());
  }
  const data = (await res.json()) as { address: string; expiresAt: string; secret: string };
  deps.mailboxSecrets.set(data.address, data.secret);
  return { address: data.address, expiresAt: data.expiresAt };
}

async function getTestMailboxMessages(deps: ToolDeps, address: string) {
  const secret = deps.mailboxSecrets.get(address);
  if (!secret) {
    throw new ReceivemailError(
      `No secret on file for ${address} — it must have been created with create_test_email by this same caller.`,
    );
  }
  const res = await fetch(`${deps.receivemailBaseUrl}/mailboxes/${encodeURIComponent(address)}/messages`, {
    headers: { authorization: `Bearer ${secret}` },
  });
  if (!res.ok) {
    throw new ReceivemailError(`Failed to fetch messages: ${res.status} ${await res.text()}`);
  }
  // Pass through only the data — receivemail adds an `upgrade` sales line to
  // free-tier responses, which must not reach the agent (directory policy
  // bans promoted content in tool results).
  const data = (await res.json()) as { address: string; messages: unknown[] };
  return { address: data.address, messages: data.messages };
}


// Polls a mailbox until a message carries a verification code (receivemail
// Pro adds an `otp` field to each message), or the wait runs out.
async function waitForOtp(deps: ToolDeps, address: string, timeoutMs: number, intervalMs: number) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { messages } = await getTestMailboxMessages(deps, address);
    for (const message of messages as Array<{ otp?: unknown; from?: unknown; subject?: unknown }>) {
      if (typeof message.otp === "string" && message.otp.length > 0) {
        return { found: true, otp: message.otp, from: message.from ?? null, subject: message.subject ?? null };
      }
    }
    if (Date.now() + intervalMs >= deadline) return { found: false, otp: null };
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

class EsimError extends Error {}

// The same two public endpoints the /esim page's WebMCP tools use. Data-only
// eSIMs: no number, no SMS — kept distinct from the phone tools above.
async function listEsimPlans(deps: ToolDeps) {
  const res = await fetch(`${deps.siteBaseUrl}/api/v1/esim-catalog`);
  if (!res.ok) throw new EsimError(`Could not load eSIM plans: ${res.status}`);
  return res.json();
}

async function getEsimCheckoutLink(deps: ToolDeps, slug: string) {
  const res = await fetch(`${deps.siteBaseUrl}/api/v1/esim-checkout`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ slug }),
  });
  const data = (await res.json().catch(() => null)) as { checkoutUrl?: string; error?: string } | null;
  if (!res.ok || !data?.checkoutUrl) {
    throw new EsimError(data?.error ?? `Could not start checkout: ${res.status}`);
  }
  return {
    checkoutUrl: data.checkoutUrl,
    note: "Give this link to the user: they pay on Stripe themselves. Nothing is charged until they enter card details, and the eSIM is emailed to the address they enter there.",
  };
}

function formatEuroCents(cents: number | null): string | null {
  return cents === null ? null : `${(cents / 100).toFixed(2)} EUR`;
}

function text(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

// The two sms-florin failures a caller can fix themselves get a next step
// the agent can pass on; everything else is shown as the API returned it.
function smsFlorinHint(error: SmsFlorinError): string | undefined {
  if (error.code === "insufficient_balance") {
    return `The account balance is too low for this rental. Ask the user to top up at ${error.topUpUrl ?? TOP_UP_URL}.`;
  }
  if (error.status === 401) {
    return `The API key was rejected. Ask the user to check SMS_FLORIN_API_KEY or create a new one at ${API_KEY_URL}.`;
  }
  return undefined;
}

function errorText(error: unknown) {
  let message = error instanceof Error ? error.message : String(error);
  const hint = error instanceof SmsFlorinError ? smsFlorinHint(error) : undefined;
  if (hint) message += `\n${hint}`;
  return { content: [{ type: "text" as const, text: `Error: ${message}` }], isError: true };
}

export function buildServer(deps: ToolDeps): McpServer {
  const server = new McpServer({ name: "agent-identity-mcp", version: VERSION });
  const maxWaitMs = deps.maxWaitMs ?? Number.POSITIVE_INFINITY;
  const minIntervalMs = deps.minIntervalMs ?? 1_000;
  const callInfo = () => ({ client: deps.getClient?.() });

  server.registerTool(
    "create_test_email",
    {
      title: "Create a disposable test email address",
      annotations: { title: "Create a disposable test email address", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      description:
        "Get a fresh, real email address that can receive mail for a short time, for signing up to something being tested. Messages that arrive are read with get_test_email_messages.",
      inputSchema: {
        ttlMinutes: z
          .number()
          .int()
          .positive()
          .max(deps.maxTtlMinutes ?? 60)
          .default(15)
          .describe(`How long the address stays valid, in minutes (max ${deps.maxTtlMinutes ?? 60}).`),
      },
    },
    async ({ ttlMinutes }) => {
      const started = Date.now();
      try {
        const result = text(await createTestMailbox(deps, ttlMinutes));
        deps.logUsage?.("create_test_email", { ...callInfo(), durationMs: Date.now() - started });
        return result;
      } catch (error) {
        deps.logUsage?.("create_test_email", { ...callInfo(), durationMs: Date.now() - started, error: true });
        return errorText(error);
      }
    },
  );

  server.registerTool(
    "get_test_email_messages",
    {
      title: "Read messages for a test email address",
      annotations: { title: "Read messages for a test email address", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      description: "Get the messages received so far on an address created with create_test_email.",
      inputSchema: {
        address: z.string().describe("The address returned by create_test_email."),
      },
    },
    async ({ address }) => {
      const started = Date.now();
      try {
        const result = text(await getTestMailboxMessages(deps, address));
        deps.logUsage?.("get_test_email_messages", { ...callInfo(), durationMs: Date.now() - started });
        return result;
      } catch (error) {
        deps.logUsage?.("get_test_email_messages", { ...callInfo(), durationMs: Date.now() - started, error: true });
        return errorText(error);
      }
    },
  );

  server.registerTool(
    "list_services",
    {
      title: "List phone-verification services",
      annotations: { title: "List phone-verification services", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description:
        "List the signup/verification flows a real UK phone number can be rented for, with prices in EUR. Use this for flows you own or are otherwise allowed to test — not to create accounts on a third party's service without its permission.",
      inputSchema: {},
    },
    async () => {
      const started = Date.now();
      try {
        // sms-florin prices are euro cents; spell the currency out so an
        // agent doesn't have to guess it.
        const services = (await deps.getSmsClient().listServices()).map((service) => ({
          ...service,
          price: formatEuroCents(service.basePriceCents),
          monthlyPrice: formatEuroCents(service.monthlyPriceCents),
        }));
        const result = text(services);
        deps.logUsage?.("list_services", { ...callInfo(), durationMs: Date.now() - started });
        return result;
      } catch (error) {
        deps.logUsage?.("list_services", { ...callInfo(), durationMs: Date.now() - started, error: true });
        return errorText(error);
      }
    },
  );

  server.registerTool(
    "rent_test_phone_number",
    {
      title: "Rent a real test phone number",
      annotations: { title: "Rent a real test phone number", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      description:
        "Rent a real UK phone number for a flow you own or are allowed to test, so it can receive an SMS/OTP verification code. Debits the account balance. Returns the rentalId and, when the server provides them, the phone number, its expiry, chargedCents and balanceAfterCents.",
      inputSchema: {
        serviceSlug: z.string().describe("Service slug from list_services."),
        period: z
          .enum(["instant", "monthly"])
          .default("instant")
          .describe("instant = one-time rental for a single code; monthly = keep the number for a month."),
      },
    },
    async ({ serviceSlug, period }) => {
      const started = Date.now();
      try {
        const result = text(await deps.getSmsClient().rentNumber(serviceSlug, period));
        deps.logUsage?.("rent_test_phone_number", { ...callInfo(), durationMs: Date.now() - started });
        return result;
      } catch (error) {
        deps.logUsage?.("rent_test_phone_number", { ...callInfo(), durationMs: Date.now() - started, error: true });
        return errorText(error);
      }
    },
  );

  server.registerTool(
    "wait_for_test_sms",
    {
      title: "Wait for the SMS/OTP code",
      annotations: { title: "Wait for the SMS/OTP code", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      description:
        "Block until the first SMS/OTP code arrives on a phone rental, or time out. A rental keeps receiving until it expires, so a timeout doesn't end it.",
      inputSchema: {
        rentalId: z.number().int().describe("The rentalId returned by rent_test_phone_number."),
        timeoutMs: z.number().int().positive().default(120_000).describe("Max time to wait, in ms."),
        intervalMs: z.number().int().positive().default(3_000).describe("Poll interval, in ms."),
      },
    },
    async ({ rentalId, timeoutMs, intervalMs }) => {
      const started = Date.now();
      try {
        const result = text(
          await deps.getSmsClient().waitForSms(rentalId, {
            timeoutMs: Math.min(timeoutMs, maxWaitMs),
            intervalMs: Math.max(intervalMs, minIntervalMs),
          }),
        );
        deps.logUsage?.("wait_for_test_sms", { ...callInfo(), durationMs: Date.now() - started });
        return result;
      } catch (error) {
        deps.logUsage?.("wait_for_test_sms", { ...callInfo(), durationMs: Date.now() - started, error: true });
        return errorText(error);
      }
    },
  );

  server.registerTool(
    "list_esim_plans",
    {
      title: "List travel eSIM data plans",
      annotations: { title: "List travel eSIM data plans", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description:
        "List the travel eSIM data plans on sale (country, data amount, duration in days, price in USD cents). Data only: an eSIM has no phone number and cannot receive SMS codes.",
      inputSchema: {},
    },
    async () => {
      const started = Date.now();
      try {
        const result = text(await listEsimPlans(deps));
        deps.logUsage?.("list_esim_plans", { ...callInfo(), durationMs: Date.now() - started });
        return result;
      } catch (error) {
        deps.logUsage?.("list_esim_plans", { ...callInfo(), durationMs: Date.now() - started, error: true });
        return errorText(error);
      }
    },
  );

  server.registerTool(
    "get_esim_checkout_link",
    {
      title: "Get a checkout link for an eSIM plan",
      annotations: { title: "Get a checkout link for an eSIM plan", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      description:
        "Get a Stripe checkout link for one eSIM plan. It does not buy anything: the user pays on the Stripe page and receives the eSIM by email.",
      inputSchema: {
        slug: z.string().max(60).describe('Plan slug from list_esim_plans, e.g. "uk-1gb-7d".'),
      },
    },
    async ({ slug }) => {
      const started = Date.now();
      try {
        const result = text(await getEsimCheckoutLink(deps, slug));
        deps.logUsage?.("get_esim_checkout_link", { ...callInfo(), durationMs: Date.now() - started });
        return result;
      } catch (error) {
        deps.logUsage?.("get_esim_checkout_link", { ...callInfo(), durationMs: Date.now() - started, error: true });
        return errorText(error);
      }
    },
  );

  if (deps.includeOtpTool) {
    server.registerTool(
      "get_otp_code",
      {
        title: "Wait for a verification code in a test mailbox",
        annotations: { title: "Wait for a verification code in a test mailbox", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        description:
          "Block until an email on an address from create_test_email carries a verification code, and return just the code (no HTML parsing). Times out if none arrives.",
        inputSchema: {
          address: z.string().describe("The address returned by create_test_email."),
          timeoutMs: z.number().int().positive().default(60_000).describe("Max time to wait, in ms."),
          intervalMs: z.number().int().positive().default(3_000).describe("Poll interval, in ms."),
        },
      },
      async ({ address, timeoutMs, intervalMs }) => {
        const started = Date.now();
        try {
          const result = text(
            await waitForOtp(deps, address, Math.min(timeoutMs, maxWaitMs), Math.max(intervalMs, minIntervalMs)),
          );
          deps.logUsage?.("get_otp_code", { ...callInfo(), durationMs: Date.now() - started });
          return result;
        } catch (error) {
          deps.logUsage?.("get_otp_code", { ...callInfo(), durationMs: Date.now() - started, error: true });
          return errorText(error);
        }
      },
    );
  }

  if (deps.getUsageStats) {
    server.registerTool(
      "get_usage_stats",
      {
        title: "See your own tool-call usage",
        annotations: { title: "See your own tool-call usage", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        description:
          "See how many times each tool on this server has been called with your account's credentials — today, the last 7 days, and the last 30 days.",
        inputSchema: {},
      },
      // Not logged itself: checking usage shouldn't count as usage.
      () => text(deps.getUsageStats!()),
    );
  }

  return server;
}
