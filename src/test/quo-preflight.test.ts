// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { checkQuo } from "../../scripts/check-quo-readiness.mjs";

const inbox = "PNgatehouse";
const apiKey = "fake-fixture-secret";
const env = { QUO_API_KEY: apiKey, QUO_PHONE_NUMBER_ID: inbox };
const production = "https://www.gatehousehomecleaning.com";
const events = ["message.received", "message.undelivered", "message.delivered", "message.failed"];

function answers(origin = production) {
  return {
    registration: { type: "sole-prop", status: "approved", draft: false, assignedPnId: inbox, businessInfo: { idNumber: "private-fixture-only" } },
    phone: { id: inbox, phoneNumber: "+17705258599", restrictions: { messaging: { US: "unrestricted" } } },
    hooks: [{
      url: origin + "/api/resend-webhook?provider=quo", status: "enabled", events: [...events],
      resourceIds: [inbox], apiVersion: "2026-03-30", key: "private-hook-key",
    }],
  };
}
function respond(data: ReturnType<typeof answers>) {
  return vi.fn(async (url: string, request: RequestInit) => {
    expect(request.method).toBe("GET");
    expect(request.redirect).toBe("error");
    expect(request.headers).toEqual({ Authorization: apiKey, "Quo-Api-Version": "2026-03-30" });
    const body = new Map<string, unknown>([
      ["https://api.quo.com/a2p-registration", data.registration],
      ["https://api.quo.com/phone-numbers/" + inbox + "?include=restrictions", data.phone],
      ["https://api.quo.com/webhooks", data.hooks],
    ]);
    expect(body.has(url)).toBe(true);
    return Response.json({ data: body.get(url) });
  });
}

describe("read-only Quo preflight", () => {
  it("verifies exactly three provider records and never reports private values", async () => {
    const mock = respond(answers());
    const result = await checkQuo(env, mock);
    expect(mock).toHaveBeenCalledTimes(3);
    expect(result.verified).toBe(true);
    for (const sensitive of [apiKey, "private-fixture-only", "private-hook-key", inbox, "+17705258599"]) {
      expect(JSON.stringify(result)).not.toContain(sensitive);
    }
  });
  it("fails closed on an unapproved or differently assigned carrier registration or restricted number", async () => {
    const fixture = answers();
    fixture.registration.status = "pending";
    fixture.registration.assignedPnId = "PNother";
    fixture.phone.restrictions.messaging.US = "restricted";
    const result = await checkQuo(env, respond(fixture));
    expect(result.checks).toMatchObject({ soleProprietorApproved: false, registeredSenderMatches: false, usMessagingPermitted: false });
    expect(result.verified).toBe(false);
  });
  it.each(["extra-inbox", "duplicate", "missing-event", "disabled", "legacy", "wrong-number"])("rejects %s", async scenario => {
    const fixture = answers();
    if (scenario === "extra-inbox") fixture.hooks[0].resourceIds.push("PNother");
    if (scenario === "duplicate") fixture.hooks.push(fixture.hooks[0]);
    if (scenario === "missing-event") fixture.hooks[0].events.pop();
    if (scenario === "disabled") fixture.hooks[0].status = "disabled";
    if (scenario === "legacy") fixture.hooks[0].apiVersion = "v1";
    if (scenario === "wrong-number") fixture.phone.phoneNumber = "+14045550100";
    expect((await checkQuo(env, respond(fixture))).verified).toBe(false);
  });
  it("requires the pilot's dedicated receiver even if production's receiver is verified", async () => {
    const pilot = { ...env, QUO_SMS_MODE: "pilot", QUO_PILOT_SITE_ORIGIN: "https://pilot.gatehousehomecleaning.com" };
    expect((await checkQuo(pilot, respond(answers()))).verified).toBe(false);
    expect((await checkQuo(pilot, respond(answers(pilot.QUO_PILOT_SITE_ORIGIN)))).verified).toBe(true);
    const unused = vi.fn();
    for (const bad of [undefined, production, "https://example.org"]) {
      await expect(checkQuo({ ...pilot, QUO_PILOT_SITE_ORIGIN: bad }, unused)).rejects.toThrow("pilot origin");
    }
    expect(unused).not.toHaveBeenCalled();
  });
  it("only returns labeled status codes or generic failures, including for hostile provider error bodies", async () => {
    const mock = vi.fn()
      .mockResolvedValueOnce(new Response("private-error-body", { status: 403 }))
      .mockRejectedValueOnce(new Error(apiKey))
      .mockResolvedValueOnce(new Response("invalid-json"));
    const result = await checkQuo(env, mock);
    expect(result.verified).toBe(false);
    expect(result.errors).toEqual(["registration HTTP 403", "number request could not be verified", "webhooks request could not be verified"]);
    expect(JSON.stringify(result)).not.toMatch(/private-error-body|fake-fixture-secret/);
  });
});
