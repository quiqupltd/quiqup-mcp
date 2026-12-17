/**
 * `list_order_audit_events` — fetch an order's field-level audit-event
 * timeline from the Quiqup Audit service (Phase 3 / ORDS-05).
 *
 * Endpoint: GET {AUDIT_BASE_URL}/events?resourceID.eq={orderUuid} on the
 *   Audit service host (audit.quiqup.com / audit.staging.quiqup.com).
 *
 * Auth: the caller's Clerk session JWT is forwarded to Audit as a Bearer
 * token, like every other Quiqup-side tool (see lib/clients/audit.ts). Audit
 * scopes the result: Quiqup staff see every event, merchants only events for
 * their own account's orders.
 *
 * Disambiguation: this tool returns the FIELD-LEVEL audit log (who edited
 * the address, when, before/after values, etc). For the STATE-TRANSITION
 * timeline (state changes over time with associated operator/reasons), use
 * `get_order_history` — those are two different upstream services
 * (Audit vs Quiqup REST) with different payload shapes.
 */

import { z } from "zod";
import type { ToolSpec } from "./register";
import { AuditClient, AuditError } from "@/lib/clients/audit";
import { isPlatformCaller, jwtFor } from "@/lib/caller-auth";
import { environmentField } from "@/lib/clients/quiqup-env";

const inputSchema = z.object({
  order_uuid: z
    .string()
    .uuid()
    .describe(
      "The order UUID (NOT the clientOrderID — these are different). " +
        "Get it from the order details payload's `uuid` field (e.g. " +
        "`get_lastmile_order` response, or `bulk_orders_lookup[].uuid`).",
    ),
  environment: environmentField,
});

const outputSchema = z.object({}).passthrough();

/**
 * The one message for every refusal Audit can give about an order: 401 (token
 * missing or not accepted), 403 (neither staff nor linked to an account) and
 * 404. Deliberately identical across the three, and with no upstream body, no
 * token and no user or account id in it: a different text for "not yours"
 * than for "does not exist" would let a caller probe which order UUIDs exist.
 * Audit already answers another account's order with 200 and an empty
 * `events` list (a row filter), so that case never reaches this path.
 */
export const NOT_VISIBLE_MESSAGE =
  "Order not found or not visible to you. Make sure you are signed in as " +
  "the right account, then check the order UUID. Audit only returns events " +
  "for orders your account can see (Quiqup staff see all).";

const REFUSAL_STATUSES = new Set([401, 403, 404]);

export const spec: ToolSpec<typeof inputSchema, typeof outputSchema> = {
  name: "list_order_audit_events",
  description:
    "Fetch the field-level audit-event timeline for a Quiqup order. " +
    "Endpoint: GET {AUDIT_BASE_URL}/events?resourceID.eq={orderUuid} " +
    "(Audit service host — audit.quiqup.com). " +
    "Returns `{ events: [{ eventID, resourceID, occurredAt, actor, action, changes }] }`. " +
    "The frontend stores this whole response without parsing — fields beyond " +
    "the documented set may appear. " +
    "When to use which: for the FIELD-LEVEL audit log (who edited the " +
    "address, when, before/after diff), use this tool. For the " +
    "STATE-TRANSITION timeline (state changes over time with associated " +
    "operator/reasons), use `get_order_history` instead. These are " +
    "different upstream services (Audit vs Quiqup REST) with different " +
    "payload shapes. " +
    "PII warning: Audit records contain `actor.email`. Surfacing them is " +
    "expected; M6 audit-log redaction handles the at-rest layer. " +
    "Auth posture: the signed-in user's Clerk session token is forwarded to " +
    "Audit as a Bearer token. Audit scopes the result to the caller: Quiqup " +
    "staff see every order's events, merchants only their own account's, so " +
    "an order that belongs to someone else returns an empty `events` list. " +
    "Do not pass any `token`, `bearer`, or `jwt` fields — the tool surface " +
    "deliberately has none. " +
    "Error modes: a 401, 403 or 404 from Audit comes back as one tool " +
    "error, \"Order not found or not visible to you\" (sign-in not " +
    "accepted, no staff role or linked account, or no such order: Audit " +
    "does not say which, and neither does this tool); 5xx → upstream " +
    "temporarily unavailable, retry once. " +
    'Example: `{ "order_uuid": "6d0c2ad3-4dcf-4e3a-aa72-89e6f6c2a9b5", "environment": "production" }`.',
  inputSchema,
  outputSchema,
  handler: async (auth, args) => {
    if (!auth.userId) {
      throw new Error(
        "list_order_audit_events requires an authenticated user",
      );
    }

    // Audit verifies Clerk session tokens only. The tool is not on the
    // /agent/mcp allowlist today; this refuses a platform-token caller
    // explicitly in case it is ever added, rather than sending a platform
    // JWT that Audit would 401.
    if (isPlatformCaller(auth)) {
      throw new Error(
        "list_order_audit_events is not available with a platform token",
      );
    }

    // The CALLER'S OWN identity is the credential, never a service token:
    // jwtFor mints the Clerk "default"-template session JWT for auth.userId
    // (getQuiqupReadyJwt), the token Quiqdash sends too. Audit derives scope
    // from it: staff see every order, a merchant only its account's. Under
    // impersonation auth.userId is already the target, so the target's
    // scope applies. A mint failure propagates: no token, no request.
    const jwt = await jwtFor(auth, args.environment);
    const client = new AuditClient({ jwt, environment: args.environment });

    // Dotted query-key (resourceID.eq) per source-doc §19 B line 4259.
    // URLSearchParams round-trips the literal `.` intact. Merchants MUST
    // filter by resourceID (eq/in) or Audit answers 400.
    let data: unknown;
    try {
      data = await client.request("GET", "/events", {
        query: { "resourceID.eq": args.order_uuid },
      });
    } catch (err) {
      if (err instanceof AuditError && REFUSAL_STATUSES.has(err.status)) {
        return {
          content: [{ type: "text" as const, text: NOT_VISIBLE_MESSAGE }],
          isError: true,
        };
      }
      throw err;
    }

    return {
      content: [
        { type: "text" as const, text: JSON.stringify(data, null, 2) },
      ],
    };
  },
};
