/**
 * `update_shipping_profile` — replace a Quiqdash shipping profile (dispatcher
 * rule set) via PUT /partner/dispatcher/rule-sets/{id} on platform-api.
 *
 * FULL replace, as Quiqdash does it: the rules you send become the profile's
 * rules. Read it first with `list_shipping_profiles` and resend every rule
 * you want to keep.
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
  id: z.number().int().positive().describe("Rule-set id from list_shipping_profiles."),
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
  name: "update_shipping_profile",
  description:
    "Replace an existing Quiqdash shipping profile (dispatcher rule set). PUT " +
    "/partner/dispatcher/rule-sets/{id} on platform-api.quiqup.com. FULL " +
    "replace: send every rule you want to keep — read it first with " +
    "`list_shipping_profiles`. Same fields and rules as " +
    "`create_shipping_profile`; use dry_run to show the body first. " +
    "Error modes: 401/403 → auth; 404 → no such profile; 422 → validation; " +
    "5xx → retry.",
  inputSchema,
  outputSchema,
  guardrails: {
    rateLimit: { capacity: 10, refillPerSec: 10 / 60 },
    idempotency: { keyArg: "idempotency_key", ttlMs: 15 * 60 * 1000 },
    audit: true,
  },
  handler: async (auth, args) => {
    if (!auth.userId) {
      throw new Error("update_shipping_profile requires an authenticated user");
    }
    const body = buildRuleSetBody(args);
    const path = `${RULE_SETS_PATH}/${encodeURIComponent(String(args.id))}`;
    if (args.dry_run) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ dry_run: true, method: "PUT", path, body }, null, 2),
          },
        ],
      };
    }
    const jwt = await jwtFor(auth, args.environment);
    const base = getPlatformApiBaseUrl(args.environment);
    const res = await fetch(`${base}${path}`, {
      method: "PUT",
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
