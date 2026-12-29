import {buildWorkRooms} from "../api/_work_scope.js";
import {partnerRoomNames} from "../src/lib/teamRooms.js";
import {scopeReviewRooms} from "../api/_room_report.js";
// Preview-only QA, isolated Stripe test account and one Resend simulator address. No application route or database writes.
import {randomUUID} from "node:crypto";
import {createInvitation,readInvitation,quotePreview} from "../api/_invitation.js";
import {createChargeKey,getIntent,verifyIntentForObligation} from "../api/_payment_intent.js";

// Preview-build QA only. All external requests in the application remain blocked.
// Only these fixed test-mode Stripe operations are permitted.
const providerFetch = globalThis.fetch.bind(globalThis);
const testKey = process.env.STRIPE_SECRET_KEY;
const envOK = process.env.VERCEL_ENV==="preview" && process.env.VERCEL_GIT_COMMIT_REF==="qa/paired-visit-sandbox-20261229" &&
  /^(sk|rk)_test_/.test(testKey||"") && process.env.SUPABASE_URL?.replace(/\/$/,"")==="https://prsrymygmmpqwvzdmeuz.supabase.co";
let qaCid="", qaPm="", setupOK=false, approvedInTest=false, piReturned="", savedBooking="";
const prefix="gh-qa29-team-300-20261229-v1";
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

safe(envOK&&Date.now()<Date.parse("2026-12-29T23:59:59Z")&&(await provider("/balance")).livemode===false);
process.env.ADMIN_TOKEN=randomUUID();
const trial=createInvitation({email:"example@qa.invalid",zip:"30518",amount_cents:41400,promo_amount_cents:30000,bedrooms:4,full_baths:3,half_baths:1,windows:0,all_windows:true,pets:true,garage:true,basement:true,laundry:true},process.env.ADMIN_TOKEN);
safe(trial?.promo_code);
const offer=readInvitation(new URL(trial!.url).hash.slice(8));
safe(offer&&quotePreview(offer,"invalid")===null&&!quotePreview(offer,undefined)?.promo_amount_cents);
const amount=quotePreview(offer!,trial!.promo_code)?.promo_amount_cents;
safe(amount===30000);
const rooms = buildWorkRooms({deep:true, bedrooms:"4",fullBaths:"3",halfBaths:"1",addons:{pets:true}, extraZones:"Finished basement,Garage,Laundry room"});
const assignments = partnerRoomNames(rooms);
safe(rooms.length===14&&assignments.size===8);
for (const room of rooms) {
  for(const result of ["partial","skipped"] as const) {
    const mixed=rooms.map(r=>({...r,result:r.name===room.name?result:"complete" as const}));
    safe(scopeReviewRooms(mixed).length===1&&scopeReviewRooms(mixed)[0].name===room.name);
  }
}
safe(scopeReviewRooms(rooms.map(r=>({...r,result:"complete" as const}))).length===0);
console.log("QA29 all 28 incomplete room cases held and complete report eligible.");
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

const mailKey=process.env.RESEND_API_KEY;
if(mailKey){
  try {
    const r=await providerFetch("https://api.resend.com/emails",{method:"POST",redirect:"error",signal:AbortSignal.timeout(10000),
        headers:{"Authorization":"Bearer "+mailKey,"Content-Type":"application/json","Idempotency-Key":prefix+"-mail"},
        body:JSON.stringify({from:"Gatehouse Home Cleaning <info@gatehousehomecleaning.com>",to:["delivered@resend.dev"],subject:"Gatehouse isolated delivery test",text:"Simulated notification only. No visit or payment is scheduled."})});
    console.log("QA29 Resend simulator status",r.status);
    if(r.ok){
      const {id}=await r.json();
      if(/^[0-9a-f-]{36}$/i.test(id)){
        await new Promise(resolve=>setTimeout(resolve,3500));
        const status=await providerFetch("https://api.resend.com/emails/"+id,{redirect:"error",headers:{Authorization:"Bearer "+mailKey},signal:AbortSignal.timeout(10000)});
        console.log("QA29 provider confirms simulator delivery:",status.ok&&(await status.json()).last_event==="delivered");
      }
    }
  }catch{console.log("QA29 simulator status unavailable");}
}else console.log("QA29 mail not configured");
