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
    const hooks=await get("https://api.resend.com/webhooks",{Authorization:"Bearer "+re});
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
import {dbInsert} from "../api/_db.js";
import {chargeVisit} from "../api/_payment_obligation.js";
import {sendPreparedClientEmail} from "../api/_email_delivery.js";
import {reportEmail,reportReminderEmail,emailReviewDeadline} from "../api/_email_copy.js";
import {randomUUID} from "node:crypto";
import {createInvitation,readInvitation,quotePreview,addAgreedRooms} from "../api/_invitation.js";
import {buildWorkRooms} from "../api/_work_scope.js";
import {bookedWork} from "../api/card-status.js";
import {partnerRoomNames} from "../src/lib/teamRooms.js";
const safeName=(s:unknown)=>typeof s==="string"&&/^[a-z_]{1,50}$/.test(s)?s:"other";
let stage="setup";
let peer=null,drop=false,dropCount=0,pmHttp=[],sendHttp=[],sendIssue=[],customers=new Set<string>();
const observe=async (r:Response)=>{let body=await r.clone().json().catch(()=>({}));return body};
globalThis.fetch=async(input,init={})=>{
  const u=new URL(String(input)),verb=init.method||"GET";
  if (u.origin===origin && /^\/rest\/v1\/gh_(visits|events)$/.test(u.pathname) && ["GET","POST","PATCH"].includes(verb)){
    if(verb==="POST")guard(JSON.parse(String(init.body)).booking_id?.startsWith(tag));
    if(verb==="PATCH")guard(peer && u.searchParams.get("id")==="eq."+peer);
    return raw(input,{...init,redirect:"error"});
  }
  if(u.origin==="https://api.resend.com" && u.pathname==="/emails"&&verb==="POST"){
    const body=JSON.parse(String(init.body));
    guard(body.to?.length===1&&["delivered@resend.dev","bounced@resend.dev"].includes(body.to[0])&&
        !body.bcc&&!body.cc&&!body.reply_to&&!body.attachments&&body.subject.startsWith("[QA 4fa03a46]")&&!/\?(?:ct|bt)=/.test(String(init.body)));
    const r=await raw(input,{...init,redirect:"error"}); sendHttp.push(r.status);
    if(!r.ok){const e=await observe(r);sendIssue.push(safeName(e.name));}
    return r;
  }
  guard(u.origin==="https://api.stripe.com"&&ready.sandbox && ready.noWebhooks && ready.noDestinations &&
    /^\/v1\/payment_intents(?:\/search|\/pi_[\w]+(?:\/confirm)?)?$/.test(u.pathname));
  if(verb==="POST"){
    const p=new URLSearchParams(String(init.body));
    guard(p.get("payment_method")?.startsWith("pm_")&&!p.has("receipt_email"));
    if(u.pathname==="/v1/payment_intents")guard(p.get("amount")==="30000"&&p.get("currency")==="usd"&&customers.has(p.get("customer"))&&p.get("metadata[gh_booking_id]")?.startsWith(tag));
  } else guard(verb==="GET");
  const r=await raw(input,{...init,redirect:"error"});
  if(verb==="POST"){
    const data=await observe(r);
    pmHttp.push([r.status,safeName(data.status||data.error?.code)]);
    if(drop&&r.ok&&data.livemode===false&&data.status==="succeeded"){drop=false;dropCount++;throw Error("simulated connection loss");}
  }
  return r;
};
async function mailTest(){
  if(!re)return;
  const time=Date.parse("2027-01-03T16:00:00Z");
  const info={firstName:"Sandbox",link:"https://example.invalid/test-only"};
  const results=[];
  for(const kind of ["delivered","bounced"]){
    const copy=kind==="delivered"?reportEmail({...info,amount:"$300",deadline:emailReviewDeadline(time),autoChargeBlocked:false}):
      reportReminderEmail({...info,nowMs:time-3600000,issueDeadlineMs:time});
    guard(copy.text.includes("Atlanta time"));
    const args={secretKey:randomUUID(),providerKey:re,bookingId:tag,visitId:null,kind:"reminder-"+tag+"-"+kind,
      body:JSON.stringify({from:"Gatehouse Home Cleaning <info@gatehousehomecleaning.com>",to:[kind+"@resend.dev"],subject:"[QA 4fa03a46] Sandbox "+kind,...copy})};
    const first=await sendPreparedClientEmail(args);
    if(!first.ok)break;
    const retry=await sendPreparedClientEmail(args);
    guard(retry.ok&&retry.id===first.id&&/^[0-9a-f-]{36}$/i.test(first.id));
    let code=0,status="";
    for(let i=0;i<4;i++){
      await new Promise(done=>setTimeout(done,2500));
      const r=await get("https://api.resend.com/emails/"+first.id,{Authorization:"Bearer "+re});
      code=r.http;status=safeName(r.data?.last_event);
      if(!r.data||status===kind)break;
    }
    results.push({kind,sameId:true,code,status});
  }
  await report("mail",{sendHttp,sendIssue,results});
}
await mailTest().catch(()=>report("mail_error",{sendHttp,sendIssue}));
guard(ready.sandbox&&ready.noWebhooks&&ready.noDestinations);
async function stripe(path:string,fields?:Record<string,string>,suffix?:string){
  guard(path.startsWith("/")&&!path.includes("..")&&(!fields||!fields.email&&!fields.receipt_email&&suffix));
  const r=await raw("https://api.stripe.com/v1"+path,{
    method:fields?"POST":"GET",redirect:"error",signal:signal(),
    headers:{Authorization:"Bearer "+sk,...(fields?{"Content-Type":"application/x-www-form-urlencoded","Idempotency-Key":tag+"-"+suffix}:{})},
    ...(fields?{body:new URLSearchParams(fields).toString()}:{})
  });
  const d=await r.json(); if(!r.ok){await report("api_problem",{stage,code:r.status,problem:safeName(d.error?.code),field:safeName(d.error?.param)});guard(false)}
  guard(d.object==="list"?d.has_more===false&&d.data.every(x=>x.livemode===false):d.livemode===false);
  return d;
}
env.ADMIN_TOKEN=randomUUID();
const email="demo-4fa03a46@example.invalid";
const trial=createInvitation({email,zip:"30518",amount_cents:41400,promo_amount_cents:30000,bedrooms:4,full_baths:3,half_baths:1,windows:0,all_windows:true,pets:true,garage:true,basement:true,laundry:true},env.ADMIN_TOKEN);
guard(trial?.promo_code);
const offer=readInvitation(new URL(trial.url).hash.slice(8));
guard(offer&&quotePreview(offer,"invalid")===null&&!quotePreview(offer,undefined)?.promo_amount_cents);
const amount=quotePreview(offer,trial.promo_code)?.promo_amount_cents;
guard(amount===30000);
const rooms=buildWorkRooms({deep:true,bedrooms:"4",fullBaths:"3",halfBaths:"1",addons:{pets:true}});
addAgreedRooms(rooms,offer);
const display=bookedWork({rooms});
guard(rooms.length===14&&partnerRoomNames(rooms).size===8&&display.includes("Garage")&&display.includes("Kitchen"));
async function runScenario(scenario:string){
  stage="setup";
  const bid=tag+"-"+scenario;
  const data:Record<string,unknown>={scenario};
  const prior=await dbSelectStrict("gh_visits","booking_id=eq."+bid+"&select=id,booking_id,is_test,status,report_sent_at,stripe_customer_id&limit=2");
  guard(prior.ok&&prior.rows.length<=1);
  let row=prior.rows[0];
  if(row)guard(row.is_test===true&&row.booking_id===bid);
  const c=await stripe("/customers",{"metadata[qa_case]":bid},scenario+"-customer");
  guard(/^cus_[a-zA-Z0-9]+$/.test(c.id)&&!c.email&&c.metadata.qa_case===bid&&(!row||row.stripe_customer_id===c.id));
  customers.add(c.id);
  const list=async (kind:string)=>(await stripe("/"+kind+"?customer="+c.id+"&limit=10")).data;
  if(!row){
    guard((await list("payment_intents")).length===0&&(await list("charges")).length===0);
    row=await dbInsert("gh_visits",{is_test:true,booking_id:bid,client_email:email,client_name:"Sandbox QA",stripe_customer_id:c.id,
      amount_cents:amount,visit_date:"2026-12-29",status:"report_sent",report_status:"sent",report_sent_at:new Date(Date.now()-60000).toISOString(),
      checklist:{rooms:rooms.map(r=>({...r,result:"complete",items:r.items.map(i=>({...i,done:true}))}))}});
  }
  guard(row?.is_test===true&&row.id&&row.stripe_customer_id===c.id);
  peer=row.id;
  const events=async()=>{let log=await dbSelectStrict("gh_events","booking_id=eq."+bid+"&order=id.desc&select=event,detail&limit=60");guard(log.ok);return log.rows};
  const mark=async (event,detail,actor="system")=>guard(await logEventStrict(row.id,bid,actor,event,detail));
  if(row.status==="paid"){await report("recheck",{scenario,intents:(await list("payment_intents")).length,paid:(await list("charges")).filter(x=>x.paid&&x.captured).length});return;}
  guard(["report_sent","payment_pending"].includes(row.status));
  stage="card";
  let pm="";
  if(scenario==="approve"){
    const checkout=await stripe("/checkout/sessions",{customer:c.id,mode:"setup",currency:"usd","payment_method_types[0]":"card",client_reference_id:bid,success_url:"https://example.invalid/test",cancel_url:"https://example.invalid/cancel"},"checkout");
    guard(checkout.id.startsWith("cs_test_")&&checkout.mode==="setup"&&!checkout.amount_total&&!checkout.payment_intent);
    if(checkout.status==="open"){
      const current=await stripe("/checkout/sessions/"+checkout.id);
      if(current.status==="open")guard((await stripe("/checkout/sessions/"+checkout.id+"/expire",{},"expire")).status==="expired");
    }
    const setup=await stripe("/setup_intents",{customer:c.id,payment_method:"pm_card_visa","payment_method_types[0]":"card",usage:"off_session",confirm:"true"},"save");
    guard(setup.status==="succeeded"&&setup.customer===c.id);
    pm=setup.payment_method;
    if(!(await events()).some(e=>e.event==="payment_claimed")){
      guard((await list("payment_intents")).length===0&&(await list("charges")).length===0);
      await report("card",{setup:true,cardSaved:true,paidAtSetup:0,amount,rooms:rooms.length});
    }
  }else{
    const method=scenario==="decline"?"pm_card_chargeCustomerFail":"pm_card_authenticationRequired";
    const attached=await stripe("/payment_methods/"+method+"/attach",{customer:c.id},scenario+"-method");
    guard(attached.customer===c.id);
    pm=attached.id;
  }
  guard(pm.startsWith("pm_"));
  const history=await events();
  if(!history.some(e=>e.event==="card_confirmed"))await mark("card_confirmed",{payment_method_id:pm},"client");
  if(!history.some(e=>e.event==="report_sent"))await mark("report_sent",{version:1,email_sent:false});
  const deps={setCustomerMeta:async(patch)=>{const fields={};for(const [k,v] of Object.entries(patch))fields["metadata["+k+"]"]=String(v);await stripe("/customers/"+c.id,fields,scenario+"-sync");},sendReceipt:async()=>false,sendPaymentFailedEmail:async()=>{}};
  const pay=(override={})=>chargeVisit({secretKey:sk,bookingId:bid,expectedVisitId:row.id,customerId:c.id,customerEmail:email,paymentMethod:pm,requestedAmountCents:amount,source:"client_approve",allowedBases:["client_approved"],seenPublicationId:row.report_sent_at,nowMs:Date.now(),deps,...override});
  stage="review";
  if(!history.some(e=>e.event==="report_approved")){
    const early=await pay();
    guard(early.outcome==="blocked");
    const timer=await pay({source:"timer_24h",allowedBases:["timer_rule"],nowMs:Date.now()+26*3600000});
    guard(timer.outcome==="blocked"&&(await list("payment_intents")).length===0);
    data.withoutApproval=early.outcome;data.noDelivery=timer.outcome;
    await mark("report_approved",{via:"client",version:1},"client");
  }
  stage="payment";
  pmHttp=[];drop=scenario==="approve"&&!history.some(e=>e.event==="payment_claimed");
  let first=await pay();drop=false;
  const describe=r=>r.outcome==="paid"?"paid":safeName(r.error||r.outcome);
  data.first=describe(first);
  if(scenario==="approve"){
    data.dropped=dropCount;
    const second=await pay();data.recovery=describe(second);
    data.replay=describe(await pay());
  }else{
    data.canAuthenticate=!!first.client_secret;
    data.resumeMethod=!!first.confirmation_method_id;
  }
  stage="reconcile";
  const pis=await list("payment_intents"), charges=await list("charges");
  data.intents=pis.length; data.paid=charges.filter(a=>a.paid&&a.captured).length;
  data.usdCents=charges.filter(a=>a.currency==="usd"&&a.paid&&a.captured).reduce((a,b)=>a+b.amount_captured,0);
  data.calls=pmHttp;
  data.successCount=(await events()).filter(e=>e.event==="payment_succeeded").length;
  await report("outcome",data);
}
for(const scenario of ["approve","decline","authentication"]){
  try{await runScenario(scenario);}catch{await report("stopped",{scenario,stage});}
}
