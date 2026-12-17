/**
 * MSW-mocked suite for list/create/update_shipping_profile
 * (dispatcher rule sets on platform-api).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { http, HttpResponse } from "msw";
import { server } from "../setup/msw";
import { buildRuleSetBody } from "../../lib/tools/_shipping-profile-shared";

vi.mock("@/lib/quiqup", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, getQuiqupReadyJwt: vi.fn(async () => "test-jwt-for-msw") };
});

const auth = {
  userId: "user_test",
  orgId: null,
  sessionId: "sess_test",
  scopes: ["write"],
  bearerToken: "inbound_at_jwt_unused",
};
const authAnon = { userId: null, orgId: null, sessionId: null, scopes: [], bearerToken: null };

const PLATFORM = "https://platform-api.quiqup.com";
const SFID = "001P4000014l9czIAA";
const originalPlatformUrl = process.env.QUIQUP_PLATFORM_API_BASE_URL;

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.QUIQUP_PLATFORM_API_BASE_URL;
});
afterEach(() => {
  if (originalPlatformUrl !== undefined) process.env.QUIQUP_PLATFORM_API_BASE_URL = originalPlatformUrl;
});

const ksaDgArgs = {
  name: "KSA DDP",
  merchant_id: SFID,
  pickup_country: "AE",
  default_rule_set: true,
  rules: [
    {
      name: "KSA DG",
      active: true,
      conditions: [
        { field: "destination.country" as const, operator: "in" as const, value: ["SA"] },
        { field: "contains_dangerous_goods" as const, operator: "equals" as const, value: "true" },
      ],
      carrier_name: "Aramex - DDP - DG",
      carrier_incoterm: "DDP" as const,
    },
  ],
  default_carrier_name: "Aramex",
  default_carrier_incoterm: "DDP" as const,
};

describe("buildRuleSetBody", () => {
  it("matches the Quiqdash-v3 shape: default rule last, rule_id, JSON list values", () => {
    const body = buildRuleSetBody(ksaDgArgs);
    expect(body.merchants).toEqual([SFID]);
    expect(body.rules).toHaveLength(2);
    const [dg, def] = body.rules;
    expect(dg.carrier_accounts).toEqual(["Aramex - DDP - DG"]);
    expect(dg.merchants).toEqual([SFID]);
    expect(dg.conditions).toEqual([
      { field: "destination.country", operator: "in", rule_id: 0, value: '["SA"]' },
      { field: "contains_dangerous_goods", operator: "equals", rule_id: 0, value: "true" },
    ]);
    expect(def).toMatchObject({ name: "Default Rule", conditions: [], carrier_name: "Aramex", carrier_incoterm: "DDP" });
  });

  it("sends empty incoterm as an empty string", () => {
    const body = buildRuleSetBody({ ...ksaDgArgs, rules: [], default_carrier_incoterm: undefined });
    expect(body.default_carrier_incoterm).toBe("");
    expect(body.rules[0].carrier_incoterm).toBe("");
  });

  it("refuses a list value on equals", () => {
    expect(() =>
      buildRuleSetBody({
        ...ksaDgArgs,
        rules: [{ ...ksaDgArgs.rules[0], conditions: [{ field: "destination.country", operator: "equals", value: ["SA", "KW"] }] }],
      }),
    ).toThrow(/use "in"/);
  });
});

describe("list_shipping_profiles", () => {
  it("passes merchant_id as a query param", async () => {
    let url: URL | undefined;
    server.use(
      http.get(`${PLATFORM}/partner/dispatcher/rule-sets`, ({ request }) => {
        url = new URL(request.url);
        return HttpResponse.json([{ id: 7, name: "KSA DDP" }]);
      }),
    );
    const mod = await import("../../lib/tools/list-shipping-profiles");
    const res = await mod.spec.handler(auth, { merchant_id: SFID, environment: "production" });
    expect(url?.searchParams.get("merchant_id")).toBe(SFID);
    const first = res.content[0];
    if (first.type !== "text") throw new Error("expected text");
    expect(first.text).toContain("KSA DDP");
  });

  it("throws QuiqupHttpError on 401", async () => {
    server.use(http.get(`${PLATFORM}/partner/dispatcher/rule-sets`, () => HttpResponse.json({}, { status: 401 })));
    const mod = await import("../../lib/tools/list-shipping-profiles");
    const { QuiqupHttpError } = await import("../../lib/clients/quiqup-lastmile");
    await expect(mod.spec.handler(auth, { merchant_id: "", environment: "production" })).rejects.toBeInstanceOf(QuiqupHttpError);
  });

  it("throws without a user", async () => {
    const mod = await import("../../lib/tools/list-shipping-profiles");
    await expect(mod.spec.handler(authAnon, { merchant_id: "", environment: "production" })).rejects.toThrow(/authenticated user/);
  });
});

describe("create_shipping_profile", () => {
  it("POSTs the built body", async () => {
    let body: Record<string, unknown> | undefined;
    server.use(
      http.post(`${PLATFORM}/partner/dispatcher/rule-sets`, async ({ request }) => {
        body = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({ id: 99, ...body });
      }),
    );
    const mod = await import("../../lib/tools/create-shipping-profile");
    await mod.spec.handler(auth, { ...ksaDgArgs, dry_run: false, environment: "production" });
    expect(body).toEqual(buildRuleSetBody(ksaDgArgs));
  });

  it("dry_run makes no request", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const mod = await import("../../lib/tools/create-shipping-profile");
    const res = await mod.spec.handler(auth, { ...ksaDgArgs, dry_run: true, environment: "production" });
    expect(spy).not.toHaveBeenCalled();
    const first = res.content[0];
    if (first.type !== "text") throw new Error("expected text");
    expect(first.text).toContain('"dry_run": true');
    spy.mockRestore();
  });

  it("throws QuiqupHttpError on 422", async () => {
    server.use(http.post(`${PLATFORM}/partner/dispatcher/rule-sets`, () => HttpResponse.json({ code: "invalid" }, { status: 422 })));
    const mod = await import("../../lib/tools/create-shipping-profile");
    const { QuiqupHttpError } = await import("../../lib/clients/quiqup-lastmile");
    await expect(mod.spec.handler(auth, { ...ksaDgArgs, dry_run: false, environment: "production" })).rejects.toBeInstanceOf(QuiqupHttpError);
  });

  it("schema rejects a bad Salesforce id and fills defaults", async () => {
    const mod = await import("../../lib/tools/create-shipping-profile");
    expect(mod.spec.inputSchema.safeParse({ ...ksaDgArgs, merchant_id: "nope" }).success).toBe(false);
    const parsed = mod.spec.inputSchema.safeParse({ name: "x", merchant_id: SFID, default_carrier_name: "Aramex" });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.pickup_country).toBe("AE");
    expect(parsed.data.rules).toEqual([]);
    expect(parsed.data.environment).toBe("production");
  });
});

describe("update_shipping_profile", () => {
  it("PUTs to /{id}", async () => {
    let path: string | undefined;
    server.use(
      http.put(`${PLATFORM}/partner/dispatcher/rule-sets/:id`, ({ request }) => {
        path = new URL(request.url).pathname;
        return HttpResponse.json({ id: 42 });
      }),
    );
    const mod = await import("../../lib/tools/update-shipping-profile");
    await mod.spec.handler(auth, { id: 42, ...ksaDgArgs, dry_run: false, environment: "production" });
    expect(path).toBe("/partner/dispatcher/rule-sets/42");
  });

  it("throws without a user", async () => {
    const mod = await import("../../lib/tools/update-shipping-profile");
    await expect(mod.spec.handler(authAnon, { id: 1, ...ksaDgArgs, dry_run: false, environment: "production" })).rejects.toThrow(/authenticated user/);
  });
});
