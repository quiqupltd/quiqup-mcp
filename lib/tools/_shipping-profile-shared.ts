/**
 * Shared schema + body builder for the shipping-profile (dispatcher rule-set)
 * tools: `list_shipping_profiles`, `create_shipping_profile`,
 * `update_shipping_profile`.
 *
 * A "shipping profile" in Quiqdash (Account > Shipping Profiles) is a
 * dispatcher rule set on platform-api:
 *   GET    /partner/dispatcher/rule-sets?merchant_id=<sfid|"">
 *   POST   /partner/dispatcher/rule-sets
 *   PUT    /partner/dispatcher/rule-sets/{id}
 *
 * The body below mirrors exactly what Quiqdash-v3 sends
 * (app/routes/account/shipping-profiles/shipping-profile-form.tsx + schema.ts):
 *   - every rule is scoped to the rule set's merchants;
 *   - carrier_accounts = [carrier_name];
 *   - the default rule is appended LAST as { name: "Default Rule",
 *     conditions: [] } — the dispatcher identifies it by that name or by
 *     having no conditions;
 *   - each condition carries rule_id = its rule's index and a STRING value;
 *     list operators ("in" / "except") send a JSON-array string;
 *   - incoterms are sent as "" when absent (the API types them as string).
 *
 * Condition fields the dispatcher accepts from Quiqdash:
 *   destination.country (ISO2), destination.city, service_kind,
 *   contains_dangerous_goods (operator "equals", value "true").
 *
 * Rule-set selection is lowest-id-wins per merchant + pickup country
 * (quiqup-platform docs/architecture/carrier-selection.md), so create a
 * second profile for the same merchant and pickup country only on purpose.
 */

import { z } from "zod";

export const RULE_SETS_PATH = "/partner/dispatcher/rule-sets";

const ARRAY_OPERATORS = new Set(["in", "except"]);

export const conditionSchema = z.object({
  field: z
    .enum([
      "destination.country",
      "destination.city",
      "service_kind",
      "contains_dangerous_goods",
    ])
    .describe(
      "Condition field. destination.country takes ISO2 codes (SA, KW, ...). " +
        'contains_dangerous_goods takes operator "equals" and value "true".',
    ),
  operator: z
    .enum(["equals", "in", "except"])
    .describe('"in" / "except" take a list of values; "equals" takes one.'),
  value: z
    .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
    .describe(
      'A string for "equals", a non-empty list for "in" / "except" ' +
        '(e.g. ["SA"]).',
    ),
});

export const ruleSchema = z.object({
  name: z.string().min(1).describe('Rule name, e.g. "KSA DG".'),
  active: z.boolean().default(true),
  conditions: z
    .array(conditionSchema)
    .min(1)
    .describe(
      "All conditions must match (AND). A rule with no conditions is the " +
        "default rule — use default_carrier_name for that instead.",
    ),
  carrier_name: z
    .string()
    .min(1)
    .describe(
      'Carrier exactly as Salesforce names it, e.g. "Aramex", ' +
        '"Aramex - DDP - DG", "Naqel - Saudia". The merchant needs a ' +
        "Client Carrier Setup row for this carrier in Salesforce.",
    ),
  carrier_incoterm: z
    .enum(["DDP", "DDU"])
    .optional()
    .describe("Required for international carriers. DG carriers are DDP only."),
});

export const ruleSetFieldsSchema = {
  name: z.string().min(1).describe("Profile name shown in Quiqdash."),
  merchant_id: z
    .string()
    .regex(/^[a-zA-Z0-9]{15}([a-zA-Z0-9]{3})?$/, "Salesforce account id (15 or 18 chars)")
    .describe(
      "Salesforce account id of the merchant the profile belongs to " +
        "(the Business Account, e.g. 001P4000014l9czIAA).",
    ),
  pickup_country: z
    .string()
    .length(2)
    .default("AE")
    .describe("ISO2 pickup country. Defaults to AE."),
  default_rule_set: z
    .boolean()
    .default(true)
    .describe("Mark as the merchant's default profile (Quiqdash toggle)."),
  rules: z
    .array(ruleSchema)
    .default([])
    .describe("Ordered rules, evaluated before the default rule."),
  default_carrier_name: z
    .string()
    .min(1)
    .describe("Carrier for orders no rule matches (the Default Rule)."),
  default_carrier_incoterm: z.enum(["DDP", "DDU"]).optional(),
};

type RuleSetFields = {
  name: string;
  merchant_id: string;
  pickup_country?: string;
  default_rule_set?: boolean;
  rules?: z.input<typeof ruleSchema>[];
  default_carrier_name: string;
  default_carrier_incoterm?: "DDP" | "DDU";
};

function serializeValue(operator: string, value: string | string[]): string {
  if (ARRAY_OPERATORS.has(operator)) {
    return JSON.stringify(Array.isArray(value) ? value : [value]);
  }
  if (Array.isArray(value)) {
    if (value.length !== 1) {
      throw new Error(
        `operator "${operator}" takes one value; use "in" for a list`,
      );
    }
    return value[0];
  }
  return value;
}

/** Build the exact request body Quiqdash-v3 sends for create/update. */
export function buildRuleSetBody(args: RuleSetFields) {
  const merchants = [args.merchant_id];
  const allRules = [
    ...(args.rules ?? []).map((rule) => ({ ...rule, active: rule.active ?? true })),
    {
      name: "Default Rule",
      active: true,
      conditions: [] as z.infer<typeof conditionSchema>[],
      carrier_name: args.default_carrier_name,
      carrier_incoterm: args.default_carrier_incoterm,
    },
  ];

  return {
    name: args.name,
    merchants,
    pickup_country: (args.pickup_country ?? "AE").toUpperCase(),
    default_rule_set: args.default_rule_set ?? true,
    default_carrier_name: args.default_carrier_name,
    default_carrier_incoterm: args.default_carrier_incoterm ?? "",
    rules: allRules.map((rule, ruleIndex) => ({
      name: rule.name,
      active: rule.active,
      merchants,
      carrier_accounts: [rule.carrier_name],
      carrier_name: rule.carrier_name,
      carrier_incoterm: rule.carrier_incoterm ?? "",
      conditions: rule.conditions.map((condition) => ({
        field: condition.field,
        operator: condition.operator,
        rule_id: ruleIndex,
        value: serializeValue(condition.operator, condition.value),
      })),
    })),
  };
}
