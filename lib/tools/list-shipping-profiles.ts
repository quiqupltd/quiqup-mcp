/**
 * `list_shipping_profiles` — read the Quiqdash shipping profiles (dispatcher
 * rule sets) via GET /partner/dispatcher/rule-sets on platform-api.
 *
 * `merchant_id` is a required query param upstream; "" means unfiltered.
 * Only admin callers get filtered results — for a partner user the backend
 * ignores it and returns the caller's own profiles.
 *
 * Twin writes: `create_shipping_profile`, `update_shipping_profile`.
 * Shared shape notes: ./_shipping-profile-shared.ts
 */

import { z } from "zod";
import type { ToolSpec } from "./register";
import { jwtFor } from "@/lib/caller-auth";
import { QuiqupHttpError } from "@/lib/clients/quiqup-lastmile";
import { environmentField, getPlatformApiBaseUrl } from "@/lib/clients/quiqup-env";
import { RULE_SETS_PATH } from "./_shipping-profile-shared";

const inputSchema = z.object({
  merchant_id: z
    .string()
    .default("")
    .describe(
      "Salesforce account id to filter by (admins only). Empty = all the " +
        "caller can see.",
    ),
  environment: environmentField,
});

const outputSchema = z.object({}).passthrough();

export const spec: ToolSpec<typeof inputSchema, typeof outputSchema> = {
  name: "list_shipping_profiles",
  description:
    "List Quiqdash shipping profiles (Account > Shipping Profiles), which are " +
    "dispatcher rule sets that pick the carrier and incoterm per destination " +
    "country, city, service kind or dangerous goods. GET " +
    "/partner/dispatcher/rule-sets on platform-api.quiqup.com. Each profile " +
    "returns its rules; the rule named \"Default Rule\" (or with no " +
    "conditions) is the fallback. Admins can filter by merchant Salesforce id. " +
    "Read this before `create_shipping_profile` — the dispatcher evaluates " +
    "only ONE profile per merchant and pickup country (lowest id wins), so a " +
    "second one is usually a mistake; update the existing one instead. " +
    "Error modes: 401/403 → auth (run `whoami_platform`); 5xx → retry. " +
    'Example: `{ "merchant_id": "001P4000014l9czIAA" }`.',
  inputSchema,
  outputSchema,
  handler: async (auth, args) => {
    if (!auth.userId) {
      throw new Error("list_shipping_profiles requires an authenticated user");
    }
    const jwt = await jwtFor(auth, args.environment);
    const base = getPlatformApiBaseUrl(args.environment);
    const url = `${base}${RULE_SETS_PATH}?merchant_id=${encodeURIComponent(args.merchant_id ?? "")}`;

    const res = await fetch(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${jwt}`, Accept: "application/json" },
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
