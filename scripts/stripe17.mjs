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
import {createHash} from "node:crypto";
import {spawn,execFileSync} from "node:child_process";
import {createServer} from "node:http";
import {mkdtempSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const dir=mkdtempSync(join(tmpdir(),"gh-test-"));
let child, listener, secret="", stage="release", seen=0, httpCode=0, cliReady=false, authError=false;
const cliEnv={HOME:dir,PATH:"/usr/bin:/bin",STRIPE_CLI_TELEMETRY_OPTOUT:"1",NO_COLOR:"1"};
async function startListener(receive){
 const v="1.56.4", name="stripe_"+v+"_linux_x86_64.tar.gz";
 const url="https://github.com/stripe/stripe-cli/releases/download/v"+v+"/"+name;
 const info=await nativeFetch("https://api.github.com/repos/stripe/stripe-cli/releases/tags/v"+v,{headers:{"User-Agent":"Gatehouse-Sandbox-QA"}});
 print("release",{http:info.status});
 check(info.ok,"release");
 const asset=(await info.json()).assets.find(x=>x.name===name && x.browser_download_url===url);
 check(asset && /^sha256:[0-9a-f]{64}$/.test(asset.digest),"release_digest");
 stage="archive";
 const arch=await nativeFetch(url);check(arch.ok,"archive");
 const bytes=Buffer.from(await arch.arrayBuffer());
 check("sha256:"+createHash("sha256").update(bytes).digest("hex")===asset.digest,"digest");
 writeFileSync(join(dir,"cli.tar.gz"),bytes,{mode:0o600});
 execFileSync("tar",["-xzf","cli.tar.gz","stripe"],{cwd:dir,env:cliEnv,stdio:"ignore"});
 stage="listen";
 listener=createServer(receive);
 await new Promise((resolve,reject)=>{listener.once("error",reject);listener.listen(0,"127.0.0.1",resolve)});
 child=spawn(join(dir,"stripe"),["listen","--events","payment_intent.succeeded","--forward-to","http://127.0.0.1:"+listener.address().port+"/stripe"],{env:{...cliEnv,STRIPE_API_KEY:env.STRIPE_SECRET_KEY},stdio:["ignore","pipe","pipe"],cwd:dir});
 let data="";
 const parse=c=>{data=(data+c.toString()).slice(-6000);const key=data.match(/whsec_[A-Za-z0-9]+/);if(key&&key[0].length>25) secret=key[0];if(/ready!/i.test(data))cliReady=true;if(/authentication failed|denied|forbidden|unauthorized|cli access is disabled/i.test(data))authError=true};
 child.stdout.on("data",parse);child.stderr.on("data",parse);
 child.on("error",()=>{authError=true});
 for(let i=0;i<100&&!authError&&child.exitCode===null&&!(secret&&cliReady);i++)await wait(200);
 print("cli",{ready:cliReady,signing:!!secret,denied:authError,exit:child.exitCode});
 check(cliReady&&secret&&!authError,"listen");
}
function closeListener(){if(child)child.kill(); if(listener)listener.close();rmSync(dir,{recursive:true,force:true})}
check(!routing.enabledHooks&&!routing.enabledDestinations,"unexpected_routing");
try{await startListener((req,res)=>{res.statusCode=204;res.end()})}catch(e){print("unavailable",{stage})}finally{closeListener()}
