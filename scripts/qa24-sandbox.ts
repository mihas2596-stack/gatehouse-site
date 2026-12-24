// Server-only QA. Build after successful, sandbox-only checks. No delivery, database access or public route.
import {randomUUID} from "node:crypto";
import {createInvitation,readInvitation,quotePreview} from "../api/_invitation.js";
import {createChargeKey,getIntent,verifyIntentForObligation} from "../api/_payment_intent.js";

// Preview-build QA only. All external requests in the application remain blocked.
// Only these fixed test-mode Stripe operations are permitted.
const providerFetch = globalThis.fetch.bind(globalThis);
const testKey = process.env.STRIPE_SECRET_KEY;
const envOK = process.env.VERCEL_ENV==="preview" && process.env.VERCEL_GIT_COMMIT_REF==="qa/isolated-300-20261224" &&
  /^(sk|rk)_test_/.test(testKey||"") && process.env.SUPABASE_URL?.replace(/\/$/,"")==="https://prsrymygmmpqwvzdmeuz.supabase.co";
let qaCid="", qaPm="", setupOK=false, approvedInTest=false, piReturned="", savedBooking="";
const prefix="gh-qa24-team-300-20261224-v1";
function safe(ok:unknown){if(!ok)throw Error("Synthetic sandbox assertion failed");}
async function provider(path:string,fields?:Record<string,string>,tag?:string){
  safe(envOK && path.startsWith("/") && !path.includes(".."));
  const r=await providerFetch("https://api.stripe.com/v1"+path,{method:fields?"POST":"GET",redirect:"error",signal:AbortSignal.timeout(17000),
      headers:{Authorization:"Bearer "+testKey,...(fields?{"Content-Type":"application/x-www-form-urlencoded","Idempotency-Key":prefix+"-"+tag}:{})},
      ...(fields?{body:new URLSearchParams(fields).toString()}:{})});
  safe(r.ok);const result=await r.json();
  safe(result.object==="list"?result.has_more===false&&result.data.every((d:any)=>d.livemode===false):result.livemode===false);
  return result;
}

safe(envOK&&Date.now()<Date.parse("2026-12-25T12:00:00Z")&&(await provider("/balance")).livemode===false);
process.env.ADMIN_TOKEN=randomUUID();
const trial=createInvitation({email:"example@qa.invalid",zip:"30518",amount_cents:41400,promo_amount_cents:30000,bedrooms:4,full_baths:3,half_baths:1,windows:0,all_windows:true,pets:true,garage:true,basement:true,laundry:true},process.env.ADMIN_TOKEN);
safe(trial?.promo_code);
const offer=readInvitation(new URL(trial!.url).hash.slice(8));
safe(offer&&quotePreview(offer,"invalid")===null&&!quotePreview(offer,undefined)?.promo_amount_cents);
const amount=quotePreview(offer!,trial!.promo_code)?.promo_amount_cents;
safe(amount===30000);
const c=await provider("/customers",{"metadata[qa_case]":prefix},"customer");
safe(/^cus_[a-zA-Z0-9]+$/.test(c.id)&&!c.email&&c.metadata.qa_case===prefix);
qaCid=c.id;
const intents=async()=>(await provider("/payment_intents?limit=5&customer="+qaCid)).data;
const charges=async()=>(await provider("/charges?limit=5&customer="+qaCid)).data;
const previous=await intents();
safe(previous.length<=1);
if(previous.length){
  // Never pay twice. Reconcile only this runner's fixture, including a first attempt interrupted after Stripe success.
  const p=previous[0];
  safe(p.metadata.gh_booking_id && p.customer===qaCid && p.status==="succeeded" && p.amount_received===amount && p.currency==="usd");
  const setup=(await provider("/setup_intents?customer="+qaCid+"&limit=5")).data;
  safe(setup.some(x=>x.payment_method===p.payment_method&&x.status==="succeeded"&&x.customer===qaCid&&x.created<=p.created));
  savedBooking=p.metadata.gh_booking_id;piReturned=p.id;
}else{
  safe((await charges()).length===0);
  savedBooking=prefix;
  const s=await provider("/checkout/sessions",{customer:qaCid,mode:"setup",currency:"usd",locale:"en","payment_method_types[0]":"card",client_reference_id:savedBooking,success_url:"https://example.invalid/success",cancel_url:"https://example.invalid/cancel"},"setup-session");
  safe(s.id.startsWith("cs_test_")&&s.customer===qaCid&&s.mode==="setup"&&!s.payment_intent&&!s.amount_total&&s.client_reference_id===savedBooking);
  if(s.status==="open")safe((await provider("/checkout/sessions/"+s.id+"/expire",{},"expire-session")).status==="expired");
  const setup=await provider("/setup_intents",{customer:qaCid,payment_method:"pm_card_visa","payment_method_types[0]":"card",usage:"off_session",confirm:"true"},"card");
  safe(setup.status==="succeeded"&&setup.customer===qaCid&&setup.payment_method?.startsWith("pm_"));
  qaPm=setup.payment_method;
  safe((await charges()).length===0&&(await intents()).length===0);
  const fields={currency:"usd",customer:qaCid,payment_method:qaPm,off_session:"true",confirm:"true",amount:String(amount),description:"Test cleaning approval","metadata[gh_booking_id]":savedBooking,"metadata[gh_report_version]":"1"};
  const pay=()=>provider("/payment_intents",fields,createChargeKey(savedBooking,1,qaPm));
  const pi=await pay();
  safe(pi.status==="succeeded"&&pi.amount_received===amount&&pi.payment_method===qaPm);
  safe((await pay()).id===pi.id);
  piReturned=pi.id;
}
const actual=await getIntent(testKey!,piReturned);
safe(actual.status==="ok" && actual.intent.status==="succeeded" && verifyIntentForObligation(actual.intent,{amountCents:amount!,currency:"usd",bookingId:savedBooking,customerId:qaCid})===null);
const captured=await charges();
safe((await intents()).length===1&&captured.length===1&&captured[0].status==="succeeded"&&captured[0].paid&&captured[0].captured&&captured[0].amount_captured===30000&&captured[0].currency==="usd"&&captured[0].payment_intent===piReturned);
console.log("Verified synthetic invitation, Stripe sandbox setup and one USD 300 capture.");
