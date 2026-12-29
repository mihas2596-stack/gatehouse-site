// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { Readable } from "node:stream";
import { dbRpc } from "../../api/_db";
import handler from "../../api/_sms_handler";
import callback from "../../api/resend-webhook";
import { handleQuoEvent } from "../../api/_quo_webhook";

vi.mock("../../api/_db", () => ({ dbRpc: vi.fn() }));
const rpc = vi.mocked(dbRpc);
const phone = "+14045550123", inbox = "PNfixture", key = "whsec_" + Buffer.from("fixture-key-for-test").toString("base64");
const payload = { id: "fixture", kind: "confirmed", date: "2099-12-18", name: "Maria", window: "9-11 AM", link_token: "a".repeat(32), phone, test: true };
const provider = vi.fn();
function response() {
  return { code: 0, status(n: number) { this.code = n; return this; }, end: vi.fn(), json: vi.fn(), setHeader: vi.fn() };
}
async function dispatch() {
  const res = response();
  await handler({ method: "GET", headers: { authorization: "Bearer fixture" }, url: "/api/visit?sms=1" }, res);
  return res.code;
}
function queue(item: unknown = payload) {
  rpc.mockResolvedValueOnce({ id: payload.id }).mockResolvedValueOnce(item).mockResolvedValueOnce(true).mockResolvedValueOnce({});
}
const acknowledgment = { data: { id: "ACfixture", phoneNumberId: inbox, to: [phone] } };
beforeEach(() => {
  for (const [k,v] of Object.entries({ QUO_SMS_MODE: "pilot", STRIPE_SECRET_KEY: "sk_test_fixture", QUO_PILOT_SITE_ORIGIN:"https://pilot.gatehousehomecleaning.com", QUO_PILOT_PHONE: phone, QUO_API_KEY: "fixture", QUO_PHONE_NUMBER_ID: inbox,
    SMS_CRON_SECRET: "fixture", QUO_WEBHOOK_SECRET: key })) vi.stubEnv(k,v);
  rpc.mockReset(); provider.mockReset(); vi.stubGlobal("fetch", provider);
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("Quo worker", () => {
  it.each([[202,"accepted"],[429,"retry"],[400,"failed"],[401,"failed"],[402,"failed"],[403,"failed"],[408,"unknown"],[500,"unknown"],[503,"unknown"],[0,"unknown"]] as const)(
    "classifies provider result %i", async (status, outcome) => {
      queue();
      if (status) provider.mockResolvedValueOnce(Response.json(acknowledgment, {status}));
      else provider.mockRejectedValueOnce(new Error("response lost"));
      expect(await dispatch()).toBe(200);
      expect(provider).toHaveBeenCalledTimes(1);
      const [url, options] = provider.mock.calls[0];
      expect(url).toBe("https://api.quo.com/messages");
      expect(options.headers).toEqual({Authorization: "fixture", "Quo-Api-Version":"2026-03-30","Content-Type":"application/json"});
      expect(JSON.parse(options.body)).toEqual({from: inbox, to:[phone], content:expect.stringContaining("Gatehouse Home Cleaning:")});
      expect(rpc).toHaveBeenCalledWith("gh_quo_claim", { p_test: true, p_phone: phone });
      expect(rpc).toHaveBeenCalledWith("gh_quo_finish", expect.objectContaining({p_job:payload.id,p_result:outcome,p_provider_id:outcome === "accepted"?"ACfixture":null}));
    });
  it("records a provider-enforced opt-out even when an inbound STOP never reached the app", async () => {
    rpc.mockResolvedValueOnce({id:payload.id}).mockResolvedValueOnce(payload).mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce({});
    provider.mockResolvedValueOnce(Response.json({title:"User Opted Out"},{status:400}));
    expect(await dispatch()).toBe(200);
    expect(rpc).toHaveBeenCalledWith("gh_quo_keyword", {p_id:"reject/"+payload.id,p_phone:phone,p_keyword:"STOP",p_time:expect.any(String)});
    expect(rpc).toHaveBeenCalledWith("gh_quo_finish",expect.objectContaining({p_result:"failed",p_code:"provider_opt_out"}));
    expect(provider).toHaveBeenCalledTimes(1);
  });
  it.each([null, {}, {data:{...acknowledgment.data, to:["+14045550111"]}}, {data:{...acknowledgment.data,phoneNumberId:"PNother"}}])(
    "keeps malformed or misbound acknowledgments uncertain", async body => {
      queue(); provider.mockResolvedValue(Response.json(body, {status:202})); await dispatch();
      expect(rpc).toHaveBeenCalledWith("gh_quo_finish", expect.objectContaining({p_result:"unknown"}));
    });
  it.each([
    [{}, "obsolete"], [null, "retry"], [{...payload,phone:"+14165550123"}, "failed"],
    [{...payload,phone:"+14045550199"}, "failed"], [{...payload,test:false}, "failed"],
    [{...payload,id:"wrong"}, "failed"], [{...payload,link_token:null}, "failed"],
  ])("never sends on stale consent, invalid audience, or unsupported content", async (item,outcome) => {
    queue(item); await dispatch(); expect(provider).not.toHaveBeenCalled();
    expect(rpc).toHaveBeenCalledWith("gh_quo_finish", expect.objectContaining({p_result:outcome}));
  });
  it.each(["reminder", "changed", "report", "payment_issue", "cancelled", "paid"])("blocks pilot %s even for the allowed phone", async kind => {
    queue({ ...payload, kind });
    await dispatch();
    expect(provider).not.toHaveBeenCalled();
    expect(rpc).toHaveBeenCalledWith("gh_quo_finish", expect.objectContaining({p_result:"obsolete",p_code:"pilot_confirmation_only"}));
  });
  it("rejects unsupported live content", async () => {
    vi.stubEnv("QUO_SMS_MODE","live"); vi.stubEnv("VERCEL_ENV","production");
    queue({ ...payload, test:false, kind:"paid" });
    await dispatch();
    expect(provider).not.toHaveBeenCalled();
    expect(rpc).toHaveBeenCalledWith("gh_quo_finish", expect.objectContaining({p_result:"failed"}));
  });
  it("also rejects a Canadian NANP number in live mode", async () => {
    vi.stubEnv("QUO_SMS_MODE","live"); vi.stubEnv("VERCEL_ENV","production"); queue({...payload,phone:"+14165550123",test:false}); await dispatch();
    expect(rpc).toHaveBeenCalledWith("gh_quo_claim",{p_test:false,p_phone:null});
    expect(provider).not.toHaveBeenCalled();
  });
  it.each(["","preview","development"])("never claims live jobs outside Vercel production (%s)",async env => {
    vi.stubEnv("VERCEL_ENV",env); vi.stubEnv("QUO_SMS_MODE","live");
    expect(await dispatch()).toBe(503); expect(rpc).not.toHaveBeenCalled(); expect(provider).not.toHaveBeenCalled();
  });
  it("keeps the email-only rehearsal inert even with a configured pilot phone", async () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    expect(await dispatch()).toBe(200);
    expect(rpc).not.toHaveBeenCalled();
    expect(provider).not.toHaveBeenCalled();
  });
  it("refuses a real-card Stripe environment for a pilot send", async () => {
    vi.stubEnv("STRIPE_SECRET_KEY","sk_live_fixture");
    expect(await dispatch()).toBe(503); expect(rpc).not.toHaveBeenCalled(); expect(provider).not.toHaveBeenCalled();
  });
  it.each(["", "off", "collect_only"])("remains inert in %s mode",async mode => {
    vi.stubEnv("QUO_SMS_MODE",mode); await dispatch(); expect(rpc).not.toHaveBeenCalled(); expect(provider).not.toHaveBeenCalled();
  });
  it.each(["QUO_API_KEY","QUO_WEBHOOK_SECRET","QUO_PHONE_NUMBER_ID","QUO_PILOT_PHONE","QUO_PILOT_SITE_ORIGIN"])("fails closed without %s",async key => {
    vi.stubEnv(key,""); expect(await dispatch()).toBe(503); expect(rpc).not.toHaveBeenCalled();
  });
  it("stops after an uncertain database write following a POST", async () => {
    rpc.mockResolvedValueOnce({id:payload.id}).mockResolvedValueOnce(payload).mockResolvedValueOnce(null);
    provider.mockResolvedValueOnce(Response.json(acknowledgment,{status:202}));
    expect(await dispatch()).toBe(503); expect(provider).toHaveBeenCalledTimes(1);
  });
});

function incoming(word: string) {
  return { type:"message.received", data:{ context:{phoneNumberId:inbox,senderIdentifier:phone,recipientIdentifiers:["+17705550100"]},
    resource:{id:"ACincoming",direction:"incoming",text:word,createdAt:"2026-10-22T12:00:00Z"} } };
}
function signedRequest(body: string, signedBody = body, offset = 0, secret = key) {
  const timestamp = String(Math.floor(Date.now()/1000)+offset), id="delivery";
  const signature = createHmac("sha256",Buffer.from(secret.slice(6),"base64")).update(id+"."+timestamp+"."+signedBody).digest("base64");
  return Object.assign(Readable.from([Buffer.from(body)]), { method:"POST",url:"/api/resend-webhook?provider=quo",
    headers:{"webhook-id":id,"webhook-signature":"v1,"+signature,"webhook-timestamp":timestamp} });
}
describe("current Quo webhooks", () => {
  it.each([["STOP","STOP"],["STOPALL","STOP"],[" please stop texting me. ","STOP"],["STOP please","STOP"],
    ["HELP","HELP"],["Info","HELP"],["START","START"],["unsubscribe","STOP"]])("processes %s without sending a second confirmation", async(word,command) => {
      rpc.mockResolvedValue(true);
      const res=response();
      await callback(signedRequest(JSON.stringify(incoming(word))),res);
      expect(res.code).toBe(204);
      expect(rpc).toHaveBeenCalledWith("gh_quo_keyword",{p_id:"ACincoming",p_phone:phone,p_keyword:command,p_time:"2026-10-22T12:00:00.000Z"});
      expect(provider).not.toHaveBeenCalled();
    });
  it("ignores ordinary messages and another number", async () => {
    const other=incoming("STOP"); other.data.context.phoneNumberId="PNother";
    for(const event of [incoming("cancel my visit"),incoming("please do not stop"),other]) expect(await handleQuoEvent(event,inbox)).toBe(204);
    expect(rpc).not.toHaveBeenCalled();
  });
  it("rejects a body changed after signing, a stale signature, and a different signing key", async () => {
    const body=JSON.stringify(incoming("HELP"));
    for(const req of [signedRequest(body,body+" "),signedRequest(body,body,-310),signedRequest(body,body,0,"whsec_b3RoZXI=")]) {
      const res=response(); await callback(req,res); expect(res.code).toBe(401);
    }
    expect(rpc).not.toHaveBeenCalled();
  });
  it.each([
    ["preview","off",""], ["preview","live",""], ["development","off",""], ["","off",""],
    ["production","pilot",""], ["production","off","https://pilot.gatehousehomecleaning.com"],
  ])("restricts the pilot webhook to its test participant even when delivery is off (%s/%s)",async (env,mode,pilotOrigin) => {
    vi.stubEnv("VERCEL_ENV",env); vi.stubEnv("QUO_SMS_MODE",mode); vi.stubEnv("QUO_PILOT_SITE_ORIGIN",pilotOrigin);
    const stranger="+14045550188";
    const receive=incoming("STOP"); receive.data.context.senderIdentifier=stranger;
    const group=incoming("HELP"); group.data.context.recipientIdentifiers.push(stranger);
    const send=(recipients: string[]) => ({type:"message.delivered",data:{context:{
      phoneNumberId:inbox,senderIdentifier:"+17705550100",recipientIdentifiers:recipients},
      resource:{direction:"outgoing",id:"ACoutgoing"}}});
    for (const event of [receive,group,send([stranger]),send([phone,stranger]),send([])]) {
      const res=response(); await callback(signedRequest(JSON.stringify(event)),res); expect(res.code).toBe(204);
    }
    expect(rpc).not.toHaveBeenCalled(); expect(provider).not.toHaveBeenCalled();
    rpc.mockResolvedValue(true);
    for (const event of [incoming("HELP"),send([phone])]) {
      const res=response(); await callback(signedRequest(JSON.stringify(event)),res); expect(res.code).toBe(204);
    }
    expect(rpc).toHaveBeenCalledTimes(2);
    rpc.mockClear(); vi.stubEnv("QUO_PILOT_PHONE","");
    expect(await handleQuoEvent(incoming("STOP"),inbox)).toBe(204);
    expect(rpc).not.toHaveBeenCalled();
  });
  it("accepts a production customer's STOP and delayed delivery while outgoing SMS are off", async () => {
    vi.stubEnv("VERCEL_ENV","production"); vi.stubEnv("QUO_SMS_MODE","off"); vi.stubEnv("QUO_PILOT_SITE_ORIGIN","");
    const stranger="+14045550188", msg=incoming("STOP"); msg.data.context.senderIdentifier=stranger;
    const delivery={type:"message.delivered",data:{context:{phoneNumberId:inbox,senderIdentifier:"+17705550100",
      recipientIdentifiers:[stranger]},resource:{direction:"outgoing",id:"AClate"}}};
    rpc.mockResolvedValue(true); expect(await handleQuoEvent(msg,inbox)).toBe(204);
    expect(await handleQuoEvent(delivery,inbox)).toBe(204);
    expect(rpc).toHaveBeenCalledWith("gh_quo_keyword",expect.objectContaining({p_phone:stranger,p_keyword:"STOP"}));
    expect(rpc).toHaveBeenCalledWith("gh_quo_delivery",{p_provider_id:"AClate",p_status:"delivered"});
    expect(provider).not.toHaveBeenCalled();
  });
  it.each(["delivered","failed","undelivered"])("persists signed %s before acknowledgment",async status => {
    const event={type:"message."+status,data:{context:{phoneNumberId:inbox,senderIdentifier:"+17705550100",recipientIdentifiers:[phone]},resource:{direction:"outgoing",id:"ACoutgoing"}}};
    rpc.mockResolvedValueOnce(null).mockResolvedValueOnce(true);
    expect(await handleQuoEvent(event,inbox)).toBe(503);
    expect(await handleQuoEvent(event,inbox)).toBe(204);
    expect(rpc).toHaveBeenCalledWith("gh_quo_delivery",{p_provider_id:"ACoutgoing",p_status:status});
    expect(provider).not.toHaveBeenCalled();
  });
});
