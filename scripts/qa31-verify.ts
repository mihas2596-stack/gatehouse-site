import {dbSelectStrict,logEventStrict} from "../api/_db.js";
import {checkQuo} from "./check-quo-readiness.mjs";
const env=process.env, tag="qa-4fa03a46-1231";
const origin="https://prsrymygmmpqwvzdmeuz.supabase.co";
function guard(ok: unknown) { if (!ok) throw new Error("Isolated verification stopped"); }
guard(env.VERCEL_ENV==="preview" && env.VERCEL_GIT_COMMIT_REF==="qa/journey-4fa03a46-sandbox-1231" &&
  env.SUPABASE_URL?.replace(/\/$/,"")===origin && env.SUPABASE_SERVICE_ROLE_KEY &&
  !["live","pilot"].includes(env.SMS_MODE||"") && env.QUO_SMS_MODE!=="live" &&
  Date.now()<Date.parse("2026-12-31T13:00:00Z"));
const cfg=await dbSelectStrict("gh_quo_settings","select=live_enabled,test_enabled&limit=2");
guard(cfg.ok&&cfg.rows.length===1&&cfg.rows[0].live_enabled===false&&cfg.rows[0].test_enabled===false);
const sk=env.STRIPE_SECRET_KEY, re=env.RESEND_API_KEY;
const raw=globalThis.fetch.bind(globalThis);
const signal=()=>AbortSignal.timeout(12000);
const report=async(event:string,data:Record<string,unknown>)=>guard(await logEventStrict(null,tag,"system","qa_sandbox_"+event,data));
const get=async(url:string,headers:Record<string,string>)=>{
  try {const r=await raw(url,{redirect:"error",signal:signal(),headers});
    return {http:r.status,data:r.ok?await r.json():null};} catch {return {http:0,data:null};}
};
async function preflight(){
  const result:Record<string,unknown>={testDatabase:true, smsDispatch:false};
  if (/^(sk|rk)_test_/.test(sk||"")){
    const headers={Authorization:"Bearer "+sk};
    const [bal,ep,dest]=await Promise.all([
      get("https://api.stripe.com/v1/balance",headers),
      get("https://api.stripe.com/v1/webhook_endpoints?limit=100",headers),
      get("https://api.stripe.com/v2/core/event_destinations",{...headers,"Stripe-Version":"2026-12-16.endive"}),
    ]);
    result.sandbox=bal.data?.livemode===false;
    result.stripeHttp=[bal.http,ep.http,dest.http];
    result.noWebhooks=ep.data?.has_more===false&&ep.data.data.every(x=>x.livemode===false&&x.status==="disabled");
    result.noDestinations=Array.isArray(dest.data?.data)&&!dest.data.next_page_url&&dest.data.data.every(x=>x.status==="disabled");
    result.endpointCount=ep.data?.data?.length??null;result.destinationCount=dest.data?.data?.length??null;
  }
  if(re){
    const hooks=await get("https://api.resend.com/webhooks?limit=100",{Authorization:"Bearer "+re});
    result.resendList=hooks.http;
    if(Array.isArray(hooks.data?.data)){
      const list=hooks.data.data.filter(x=>x.status==="enabled");
      result.resendEnabled=list.length;
      const used=list.filter(x=>x.endpoint==="https://www.gatehousehomecleaning.com/api/resend-webhook");
      result.appEndpoint=used.length;
      result.coverage=Object.fromEntries(["email.delivery_delayed","email.bounced","email.failed","email.suppressed","email.delivered","email.received"].map(e=>[e,used.some(x=>x.events.includes(e))]));
    }
  }else result.resendList=null;
  if(env.QUO_API_KEY && env.QUO_PHONE_NUMBER_ID){
    const chk=await checkQuo({...env,QUO_SMS_MODE:"off"});
    result.quo=chk.checks;
  }else result.quo=null;
  return result;
}
const ready=await preflight();
await report("preflight",ready);
