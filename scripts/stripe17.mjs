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
