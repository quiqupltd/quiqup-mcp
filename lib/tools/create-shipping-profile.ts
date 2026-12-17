/**
 * `create_shipping_profile` — create a Quiqdash shipping profile (dispatcher
 * rule set) via POST /partner/dispatcher/rule-sets on platform-api.
 *
 * Body is built by `buildRuleSetBody` to match Quiqdash-v3 byte for byte in
 * shape (see ./_shipping-profile-shared.ts). Supports `dry_run` to return the
 * body without calling upstream.
 */

import { z } from "zod";
import type { ToolSpec } from "./register";
import { jwtFor } from "@/lib/caller-auth";
import { QuiqupHttpError } from "@/lib/clients/quiqup-lastmile";
import { environmentField, getPlatformApiBaseUrl } from "@/lib/clients/quiqup-env";
import {
  RULE_SETS_PATH,
  buildRuleSetBody,
  ruleSetFieldsSchema,
} from "./_shipping-profile-shared";

const inputSchema = z.object({
  ...ruleSetFieldsSchema,
  dry_run: z
    .boolean()
    .default(false)
    .describe("Return the request body without calling platform-api."),
  idempotency_key: z.string().optional(),
  environment: environmentField,
});

const outputSchema = z.object({}).passthrough();

export const spec: ToolSpec<typeof inputSchema, typeof outputSchema> = {
  name: "create_shipping_profile",
  description:
    "Create a Quiqdash shipping profile (dispatcher rule set) for a merchant: " +
    "ordered rules that pick carrier + incoterm by destination country, city, " +
    "service kind or dangerous goods, plus a default carrier. POST " +
    "/partner/dispatcher/rule-sets on platform-api.quiqup.com. " +
    "Before calling: (1) run `list_shipping_profiles` — only ONE profile per " +
    "merchant + pickup country is evaluated (lowest id wins), so update the " +
    "existing one if there is one; (2) the merchant must have a Salesforce " +
    "Client Carrier Setup row for every carrier you name (e.g. " +
    "\"Aramex - DDP - DG\" for dangerous goods, DDP only). " +
    "Use dry_run first to show the body. Error modes: 401/403 → auth; 422 → " +
    "validation (inspect body); 5xx → retry. " +
    'Example (DG perfume to Saudi, DDP): `{ "name": "KSA DDP", "merchant_id": ' +
    '"001P4000014l9czIAA", "rules": [{ "name": "KSA DG", "conditions": [' +
    '{ "field": "destination.country", "operator": "in", "value": ["SA"] }, ' +
    '{ "field": "contains_dangerous_goods", "operator": "equals", "value": "true" }], ' +
    '"carrier_name": "Aramex - DDP - DG", "carrier_incoterm": "DDP" }], ' +
    '"default_carrier_name": "Aramex", "default_carrier_incoterm": "DDP" }`.',
  inputSchema,
  outputSchema,
  guardrails: {
    rateLimit: { capacity: 10, refillPerSec: 10 / 60 },
    idempotency: { keyArg: "idempotency_key", ttlMs: 15 * 60 * 1000 },
    audit: true,
  },
  handler: async (auth, args) => {
    if (!auth.userId) {
      throw new Error("create_shipping_profile requires an authenticated user");
    }
    const body = buildRuleSetBody(args);
    if (args.dry_run) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ dry_run: true, method: "POST", path: RULE_SETS_PATH, body }, null, 2),
          },
        ],
      };
    }
    const jwt = await jwtFor(auth, args.environment);
    const base = getPlatformApiBaseUrl(args.environment);
    const res = await fetch(`${base}${RULE_SETS_PATH}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new QuiqupHttpError(res.status, await res.text());
    }
    const data = await res.json();
    return {
      content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    };
  },
};
