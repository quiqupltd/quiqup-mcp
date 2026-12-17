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
  page: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      "1-based page of events (100 per page). Omit for the first page; " +
        "request the next page while the response's `is_last_page` is false.",
    ),
  environment: environmentField,
});

// Audit's GET /events is an entrest list: a page envelope with the rows in
// `content` (audit data/ent/rest/openapi.json, EventList). passthrough keeps
// any field Audit adds later.
const outputSchema = z
  .object({
    page: z.number(),
    last_page: z.number(),
    is_last_page: z.boolean(),
    total_count: z.number(),
    content: z.array(z.object({}).passthrough()),
  })
  .passthrough();

/** Audit's maximum page size (openapi `per_page` maximum). */
const PER_PAGE = 100;

/**
 * Fixed tool-error text per Audit refusal. None of them carries the upstream
 * body, the status code, the token or any user, account or order id.
 *
 * Splitting them is safe: 401, 403 and 400 depend only on the CALLER (token
 * not verified, no staff role and no linked account, a merchant query with
 * no resource filter), never on the order. Ownership is decided by Audit's
 * row filter (rule.FilterAccountRule): another account's order answers 200
 * with `content: []`, exactly like an order with no history, and that is
 * passed through unchanged, so the two stay indistinguishable.
 */
export const AUDIT_REFUSAL_MESSAGES = {
  401: "Your session couldn't be verified by the audit service; sign in again and retry.",
  403: "Your account isn't authorised to read audit history.",
  // Audit answers 400 both for a merchant query without a resource filter
  // and for `page` past `last_page` (entrest ApplyPagination), and the tool
  // cannot tell which statelessly, so the text names both.
  400: "The audit service rejected the request: it needs an order UUID filter, and `page` must not exceed the `last_page` of the first response.",
  notFound: "Order not found or not visible to you.",
} as const;

function refusalMessage(status: number): string | null {
  if (status === 401) return AUDIT_REFUSAL_MESSAGES[401];
  if (status === 403) return AUDIT_REFUSAL_MESSAGES[403];
  if (status === 400) return AUDIT_REFUSAL_MESSAGES[400];
  if (status >= 400 && status < 500) return AUDIT_REFUSAL_MESSAGES.notFound;
  return null;
}

export const spec: ToolSpec<typeof inputSchema, typeof outputSchema> = {
  name: "list_order_audit_events",
  description:
    "Fetch the field-level audit-event timeline for a Quiqup order. " +
    "Endpoint: GET {AUDIT_BASE_URL}/events?resourceID.eq={orderUuid} " +
    "(Audit service host — audit.quiqup.com), 100 events per page. " +
    "Returns a page: `{ page, last_page, is_last_page, total_count, content: " +
    "[{ id, create_time, resource_type, resource_id, event_type, event_data, " +
    "author_id, author_email, author_name, source, account_id }] }`. When " +
    "`is_last_page` is false, call again with `page` + 1 for the rest. " +
    "When to use which: for the FIELD-LEVEL audit log (who edited the " +
    "address, when, before/after diff), use this tool. For the " +
    "STATE-TRANSITION timeline (state changes over time with associated " +
    "operator/reasons), use `get_order_history` instead. These are " +
    "different upstream services (Audit vs Quiqup REST) with different " +
    "payload shapes. " +
    "PII warning: Audit records contain `author_email`. Surfacing them is " +
    "expected; M6 audit-log redaction handles the at-rest layer. " +
    "Auth posture: the signed-in user's Clerk session token is forwarded to " +
    "Audit as a Bearer token. Audit scopes the result to the caller: Quiqup " +
    "staff see every order's events, merchants only their own account's. An " +
    "order that belongs to another account comes back as an empty " +
    "`content` list, the same as an order with no recorded edits; say only " +
    "that no events are visible, never that the order belongs to someone else. " +
    "Do not pass any `token`, `bearer`, or `jwt` fields — the tool surface " +
    "deliberately has none. " +
    "Error modes (tool error text): 401 → the session could not be verified, " +
    "the user should sign in again; 403 → the account is not authorised to " +
    "read audit history (neither Quiqup staff nor linked to an account); " +
    "400 → the request was rejected (missing order filter, or `page` past " +
    "`last_page`: stop paging); other 4xx → order not found or not " +
    "visible; 5xx or timeout → upstream temporarily unavailable, retry once. " +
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
        query: {
          "resourceID.eq": args.order_uuid,
          per_page: PER_PAGE,
          page: args.page,
        },
      });
    } catch (err) {
      const message =
        err instanceof AuditError ? refusalMessage(err.status) : null;
      if (message) {
        return {
          content: [{ type: "text" as const, text: message }],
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
