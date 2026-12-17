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
 child=spawn(join(dir,"stripe"),["listen","--events","payment_intent.succeeded,charge.refunded,charge.dispute.created","--forward-to","http://127.0.0.1:"+listener.address().port+"/stripe"],{env:{...cliEnv,STRIPE_API_KEY:env.STRIPE_SECRET_KEY},stdio:["ignore","pipe","pipe"],cwd:dir});
 let data="";
 const parse=c=>{data=(data+c.toString()).slice(-6000);const key=data.match(/whsec_[A-Za-z0-9]+/);if(key&&key[0].length>25) secret=key[0];if(/ready!/i.test(data))cliReady=true;if(/authentication failed|denied|forbidden|unauthorized|cli access is disabled/i.test(data))authError=true};
 child.stdout.on("data",parse);child.stderr.on("data",parse);
 child.on("error",()=>{authError=true});
 for(let i=0;i<100&&!authError&&child.exitCode===null&&!(secret&&cliReady);i++)await wait(200);
 print("cli",{ready:cliReady,signing:!!secret,denied:authError,exit:child.exitCode});
 check(cliReady&&secret&&!authError,"listen");
}
function closeListener(){if(child)child.kill(); if(listener)listener.close();rmSync(dir,{recursive:true,force:true})}
import cron from "../api/auto-charge";
import webhook from "../api/stripe-webhook";
import ownerStatus from "../api/booking-action";
let BID="";
const email="adjustment-17@example.test";
const stamp=x=>new Date(x).toISOString();
const result=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json"}});
const emit=console.log.bind(console);
const note=(k,v)=>emit("GH17-"+k,JSON.stringify(v));
let cid="",vid="",pm="",evt="",evtBytes,evtHeader,receipts=0,creates=0,denied=0,dueAt=0,chargeAt=0,matchedPI="",lastFailure="",simulatedEmails=0;
const dbHdr={apikey:env.SUPABASE_SERVICE_ROLE_KEY,Authorization:"Bearer "+env.SUPABASE_SERVICE_ROLE_KEY,"Content-Type":"application/json",Prefer:"return=representation"};
async function db(path,body){
 const r=await nativeFetch(dbOrigin+"/rest/v1/"+path,{headers:dbHdr,method:body?"POST":"GET",body:body?JSON.stringify(body):undefined,redirect:"error"});
 if(!r.ok) lastFailure="db"+r.status;check(r.ok,"db");return await r.json()
}
async function add(path,params,key){
 const r=await nativeFetch("https://api.stripe.com/v1/"+path,{method:"POST",redirect:"error",headers:{Authorization:"Bearer "+env.STRIPE_SECRET_KEY,"Idempotency-Key":BID+"-"+key,"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams(params)});
 const j=await r.json();if(!r.ok)lastFailure="stripe"+r.status;check(r.ok&&(j.livemode===false||(path==="refunds"&&j.object==="refund"&&j.livemode!==true&&j.payment_intent===matchedPI)),"test_response");return j;
}
const getRow=async()=> (await db("gh_visits?booking_id=eq."+BID+"&limit=1"))[0];
const getCharges=async()=>await stripeRead("/v1/charges?customer="+cid+"&limit=20");
function response(){return {code:0,body:{},setHeader(){},end(){},status(c){this.code=c;return this},json(j){this.body=j}}}
async function safeFetch(raw,opts={}){
 const u=new URL(String(raw)),m=opts.method||"GET",p=u.pathname,q=u.searchParams;
 const call=async()=>{
  const r=await nativeFetch(u,{...opts,redirect:"error"});
  if(!r.ok)lastFailure=(u.origin===dbOrigin?"database":"sandbox")+r.status;
  return r;
 };
 if(u.origin==="https://api.resend.com"&&m==="POST"){
   simulatedEmails++;
   const message=JSON.parse(String(opts.body));
   if(String(message.subject).startsWith("Your Gatehouse receipt"))receipts++;
   return result({id:"qa-local-sink-"+simulatedEmails});
 }
 if(u.origin===dbOrigin){
   const table=p.split("/").at(-1);
   if(table==="gh_visits"||table==="gh_events"){
     if(m==="GET"){
       if(table==="gh_visits"){q.set("id","eq."+vid);q.set("is_test","eq.true")}
       q.set("booking_id","eq."+BID);
       if(table==="gh_events"&&q.has("visit_id")&&q.get("visit_id")!=="eq."+vid)return result([]);
       return call();
     }
     if(m==="PATCH"&&table==="gh_visits"&&q.get("id")==="eq."+vid){
       q.set("booking_id","eq."+BID);q.set("is_test","eq.true");
       return call();
     }
     if(m==="POST"&&table==="gh_events"){
       const j=JSON.parse(String(opts.body));
       if(j.booking_id===BID&&(!j.visit_id||j.visit_id===vid))return call();
     }
   }
   if(table==="gh_webhook_events"&&evt){
     if(m==="GET"&&q.get("event_id")==="eq."+evt)return call();
     if(m==="POST"&&JSON.parse(String(opts.body)).event_id===evt)return call();
   }
   if(m==="GET"||m==="HEAD")return result([]);
 }
 if(u.origin==="https://api.stripe.com"&&new Headers(opts.headers).get("authorization")==="Bearer "+env.STRIPE_SECRET_KEY){
   if(m==="GET"){
     if(p==="/v1/customers/search"){
       const query=q.get("query")||"";
       check(query.includes("gh_state")||query.includes(BID),"search_scope");
       q.set("query",query.includes(BID)?query:query+" AND metadata['gh_booking_id']:'"+BID+"'");
       const r=await call();if(!r.ok)return r;
       const j=await r.json();check(j.data.every(x=>x.id===cid&&x.livemode===false),"search_customer");return result(j);
     }
     if(p==="/v1/customers")return result({data:[]});
     if(p==="/v1/customers/"+cid||p==="/v1/customers/"+cid+"/payment_methods"||p==="/v1/payment_methods/"+pm)return call();
     if(p==="/v1/payment_intents/search"&&q.get("query")?.includes(BID))return call();
     if(matchedPI&&p==="/v1/payment_intents/"+matchedPI)return call();
   }
   if(m==="POST"&&p==="/v1/customers/"+cid){
     const f=new URLSearchParams(String(opts.body));
     if([...f.keys()].every(k=>k.startsWith("metadata[")))return call()
   }
   if(m==="POST"&&p==="/v1/payment_intents"){
     const f=new URLSearchParams(String(opts.body));
     creates++;chargeAt=Date.now();
     if(creates===1&&chargeAt>=dueAt&&f.get("amount")==="14900"&&f.get("currency")==="usd"&&f.get("customer")===cid&&f.get("payment_method")===pm&&f.get("metadata[gh_booking_id]")===BID&&f.get("off_session")==="true"&&f.get("confirm")==="true"){
       const r=await call();const j=await r.clone().json();check(j.livemode===false&&j.customer===cid,"payment_scope");matchedPI=j.id;return r;
     }
   }
 }
 denied++;return result({},403)
}
async function postEvent(bytes,signature){
 const r=response();
 await webhook({method:"POST",headers:{"stripe-signature":signature},async *[Symbol.asyncIterator](){yield bytes}},r);
 return r;
}

const events=new Map();
async function queue(req,res){
 try{
   check(req.method==="POST"&&req.url==="/stripe","path");
   const data=[];let size=0;for await(const chunk of req){size+=chunk.length;check(size<512000,"size");data.push(chunk)}
   const bytes=Buffer.concat(data),e=JSON.parse(bytes.toString("utf8")),o=e.data?.object;
   if(e.livemode===false&&["payment_intent.succeeded","charge.refunded","charge.dispute.created"].includes(e.type)){
     const payment=e.type==="payment_intent.succeeded"?o.id:o.payment_intent;
     if(payment&&o.amount===14900&&events.size<10) events.set(payment+"-"+e.type,{bytes,header:req.headers["stripe-signature"],id:e.id});
   }
   res.writeHead(200).end()
 }catch{res.writeHead(500).end()}
}
async function scenario(kind){
 stage=kind+"-eligibility";
 BID="qa-stripe-20261217-"+kind;
 check(!await getRow(),"no_duplicate");
 stage=kind+"-customer";
 const c=await add("customers",{name:"QA "+kind,email,"metadata[gh_booking_id]":BID},"customer");
 cid=c.id;
 check((await getCharges()).data.length===0,"no_existing_charge");
 stage=kind+"-charge";
 const payment=await add("payment_intents",{customer:cid,currency:"usd",amount:"14900","payment_method_types[]":"card",payment_method:kind==="refund"?"pm_card_visa":"pm_card_createDispute",confirm:"true","metadata[gh_booking_id]":BID,"metadata[gh_report_version]":"1",description:"Isolated QA: "+kind},"charge");
 check(payment.status==="succeeded"&&payment.customer===cid&&payment.metadata.gh_booking_id===BID&&payment.amount_received===14900&&/^pi_[a-zA-Z0-9]+$/.test(payment.id),"sandbox_charge");
 matchedPI=payment.id;pm=payment.payment_method;
 if(kind==="refund"){
   stage="refund-issue";
   const reversal=await add("refunds",{payment_intent:payment.id,amount:"14900"},"reverse");
   check(reversal.payment_intent===payment.id&&reversal.status==="succeeded","sandbox_refund");
 }
 stage=kind+"-signed";
 const type=kind==="refund"?"charge.refunded":"charge.dispute.created";
 for(let i=0;i<140&&(!events.has(matchedPI+"-"+type)||!events.has(matchedPI+"-payment_intent.succeeded"));i++)await wait(300);
 const first=events.get(matchedPI+"-"+type),second=events.get(matchedPI+"-payment_intent.succeeded");
 note(kind+"-events",{signedAdjustment:!!first,signedSuccess:!!second});
 check(first&&second,"need_both_events");
 stage=kind+"-fixture";
 const sent=stamp(Date.now()-3600000);
 const v=(await db("gh_visits",{booking_id:BID,stripe_customer_id:cid,client_name:"QA "+kind,client_email:email,is_test:true,visit_date:stamp(Date.now()-86400000).slice(0,10),service:"standard",status:"payment_pending",report_status:"sent",report_sent_at:sent,amount_cents:14900,currency:"usd",issue_open:false,issue_ever:false,report_bounced:false}))[0];
 vid=v.id;
 check(!v.payment_intent_id&&v.is_test,"no_binding");
 await db("gh_events",[
   ["report_sent",{version:1,email_sent:true},sent,"system"],
   ["report_approved",{version:1},stamp(Date.now()-120000),"client"]
 ].map(([event,detail,created_at,actor])=>({event,detail:{...detail,qa_fixture:true},booking_id:BID,visit_id:vid,actor,created_at})));
 stage=kind+"-delivery";
 const start=receipts;
 evt=first.id;const a=await postEvent(first.bytes,first.header);
 const mid=await getRow();evt=second.id;const b=await postEvent(second.bytes,second.header);
 evt=first.id;const replay=await postEvent(first.bytes,first.header);
 const final=await getRow();
 const audit=await db("gh_events?booking_id=eq."+BID+"&select=event");
 const stored=await db("gh_webhook_events?source=eq.stripe&event_id=in.("+first.id+","+second.id+")&select=event_type");
 const hits=audit.filter(x=>x.event===(kind==="refund"?"payment_refunded":"payment_disputed")).length;
 const finalOk=kind==="refund"?final.status==="refunded"&&receipts===start:final.status==="paid"&&final.issue_open&&final.issue_ever;
 note(kind+"-proof",{a:a.code,b:b.code,replay:!!replay.body.deduped,stored:stored.length,bound:mid.payment_intent_id===matchedPI,state:final.status,issue:final.issue_open,hits,sink:receipts-start,denied,finalOk});
 check(finalOk&&stored.length===2&&hits===1&&replay.body.deduped&&a.code===200&&b.code===200&&mid.payment_intent_id===matchedPI,"assertion");
}
try{
 check(guards.preview&&guards.isolated&&balance.livemode===false&&env.STRIPE_SECRET_KEY.startsWith("sk_test_")&&!routing.enabledHooks&&!routing.enabledDestinations&&Date.now()<Date.parse("2026-12-18T12:00:00Z"),"scope");
 await startListener(queue);env.STRIPE_WEBHOOK_SECRET=secret;
 env.RESEND_API_KEY="local_sink";env.SMS_MODE="off";env.QUO_SMS_MODE="off";
 console.log=console.warn=console.error=console.info=()=>{};
 globalThis.fetch=safeFetch;
 for(const kind of ["refund","dispute"]){
  try{await scenario(kind)}catch{note("stop",{stage,lastFailure,denied})}
 }
}finally{globalThis.fetch=nativeFetch;closeListener()}
