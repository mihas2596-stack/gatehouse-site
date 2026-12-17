const env=process.env;
const print=(name,v)=>console.log("GH17-"+name,JSON.stringify(v));
function check(ok,step){if(!ok)throw Error(step)}
const dbOrigin="https://prsrymygmmpqwvzdmeuz.supabase.co";
const guards={preview:env.VERCEL_ENV==="preview" && env.VERCEL_GIT_COMMIT_REF==="qa/stripe-sandbox-17-dec", sandbox:/^(sk|rk)_test_/.test(env.STRIPE_SECRET_KEY||""),isolated:env.SUPABASE_URL===dbOrigin&&!!env.SUPABASE_SERVICE_ROLE_KEY,smsOff:["","off","disabled"].includes(env.SMS_MODE||"")&&["","off","disabled"].includes(env.QUO_SMS_MODE||"")};
print("scope",guards);
check(Object.values(guards).every(Boolean),"isolated_preview_required");
const nativeFetch=globalThis.fetch.bind(globalThis);
async function stripeRead(path){
 const request=await nativeFetch("https://api.stripe.com"+path,{redirect:"error",headers:{Authorization:"Bearer "+env.STRIPE_SECRET_KEY,...(path.startsWith("/v2/")?{"Stripe-Version":"2026-11-18.endive"}:{})}});
 check(request.ok,"stripe_read_"+request.status);
 return await request.json();
}
const balance=await stripeRead("/v1/balance");
check(balance.livemode===false,"sandbox_required");
const endpoints=await stripeRead("/v1/webhook_endpoints?limit=100");
const destinations=await stripeRead("/v2/core/event_destinations?limit=100");
check(endpoints.has_more===false&&destinations.next_page_url===null,"inventory_incomplete");
const enabled=(arr)=>arr.filter(x=>x.status!=="disabled").length;
const routing={enabledHooks:enabled(endpoints.data),enabledDestinations:enabled(destinations.data)};
print("routing",routing);
const dbRes=await nativeFetch(dbOrigin+"/rest/v1/gh_visits?select=payment_intent_id&status=eq.paid&amount_cents=eq.14900&paid_at=gte.2026-12-16T00:00:00Z&paid_at=lt.2026-12-17T00:00:00Z&limit=2",{redirect:"error",headers:{apikey:env.SUPABASE_SERVICE_ROLE_KEY,Authorization:"Bearer "+env.SUPABASE_SERVICE_ROLE_KEY}});
check(dbRes.ok,"db_read_failed");const paid=await dbRes.json();
check(paid.length===1&&/^pi_[a-zA-Z0-9]+$/.test(paid[0].payment_intent_id),"single_test_match_required");
const pi=await stripeRead("/v1/payment_intents/"+paid[0].payment_intent_id);
const charges=await stripeRead("/v1/charges?limit=100&payment_intent="+pi.id);
check(pi.livemode===false && pi.id===paid[0].payment_intent_id && charges.has_more===false,"payment_scope");
const successful=charges.data.filter(x=>x.status==="succeeded");
print("yesterday",{succeeded:pi.status==="succeeded",amount149:pi.amount_received===14900&&pi.currency==="usd",paidCount:successful.length,verified3DS:successful[0]?.payment_method_details?.card?.three_d_secure?.result==="authenticated",newCard:successful[0]?.payment_method_details?.card?.last4==="3184",refunded:successful.some(x=>x.refunded)});
import ownerStatus from "../api/booking-action";
const emit=console.log.bind(console);
const summary=(k,v)=>emit("GH17-"+k,JSON.stringify(v));
const dbHdr={apikey:env.SUPABASE_SERVICE_ROLE_KEY,Authorization:"Bearer "+env.SUPABASE_SERVICE_ROLE_KEY};
const timerId="qa-timer-20261217-single";
const rows=await (await nativeFetch(dbOrigin+"/rest/v1/gh_visits?select=booking_id,payment_intent_id,stripe_customer_id,status,amount_cents,report_sent_at,paid_at&or=(payment_intent_id.eq."+pi.id+",booking_id.eq."+timerId+")",{headers:dbHdr,redirect:"error"})).json();
check(rows.length===2&&rows.every(v=>v.status==="paid"&&v.amount_cents===14900),"paid_pair");
console.log=console.info=console.warn=console.error=()=>{};
if(!env.ADMIN_TOKEN)env.ADMIN_TOKEN=crypto.randomUUID();
for (const row of rows) {
 const timer=row.booking_id===timerId;
 const target=await stripeRead("/v1/payment_intents/"+row.payment_intent_id);
 const ch=await stripeRead("/v1/charges?payment_intent="+row.payment_intent_id);
 check(!target.livemode&&target.status==="succeeded"&&target.amount_received===14900&&target.metadata.gh_booking_id===row.booking_id,"bound_intent");
 const card=ch.data.find(c=>c.status==="succeeded")?.payment_method_details?.card;
 let forbidden=0;
 globalThis.fetch=async(raw,opts={})=>{
  const u=new URL(String(raw)),m=opts.method||"GET";
  if(m==="GET"&&u.origin===dbOrigin&&["/rest/v1/gh_events","/rest/v1/gh_visits"].includes(u.pathname)){
   u.searchParams.set("booking_id","eq."+row.booking_id);
   return await nativeFetch(u,{...opts,redirect:"error"})
  }
  if(m==="GET"&&u.origin==="https://api.stripe.com"){
    if(u.pathname==="/v1/customers/search"&&u.searchParams.get("query")?.includes(row.booking_id)||u.pathname==="/v1/customers/"+target.customer||u.pathname==="/v1/customers/"+target.customer+"/payment_methods"||u.pathname==="/v1/payment_methods/"+target.payment_method)
       return await nativeFetch(u,{...opts,redirect:"error"})
  }
  forbidden++;return new Response("{}",{status:403})
 };
 const r={status(c){this.code=c;return this},setHeader(){},end(){},json(o){this.body=o},code:0,body:{}};
 await ownerStatus({method:"POST",body:{action:"status",booking_id:row.booking_id},headers:{authorization:"Bearer "+env.ADMIN_TOKEN}},r);
 const matched=!!card&&r.body.card_last4===card.last4;
 summary(timer?"timer-owner":"yesterday-owner",{http:r.code,paid:r.body.state==="paid",cardMatchesCharge:matched,newCard:!timer&&r.body.card_last4==="3184",oneSuccess:ch.data.filter(x=>x.status==="succeeded").length===1,forbidden});
 globalThis.fetch=nativeFetch;
}
