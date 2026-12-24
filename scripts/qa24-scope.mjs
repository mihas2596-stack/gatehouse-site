// Isolated rehearsal. Server-side only. Never export credentials, identifiers or links.
const e=process.env;
const ensure=(value,stage)=>{if(!value)throw new Error(stage)};
const exact=e.VERCEL_ENV==='preview'&&e.VERCEL_GIT_COMMIT_REF==='qa/isolated-300-20261224';
const stripeSandbox=/^(sk|rk)_test_/.test(e.STRIPE_SECRET_KEY||"");
const isolated=e.SUPABASE_URL?.replace(/\/$/,"")==="https://prsrymygmmpqwvzdmeuz.supabase.co";
const off=[e.SMS_MODE,e.QUO_SMS_MODE].every(m=>["","disabled","off"].includes(m||""));
ensure(exact && Date.now()<Date.parse('2026-12-25T12:00:00Z'),"wrong_preview");
console.log("QA24: preview scope",{stripeSandbox,isolated,off});
ensure(stripeSandbox&&isolated&&off,"isolated_test_required");
const read=async(path)=>{
  const r=await fetch('https://api.stripe.com'+path,{headers:{Authorization:'Bearer '+e.STRIPE_SECRET_KEY,...(path.startsWith("/v2/")?{"Stripe-Version":"2026-11-18.endive"}:{})},signal:AbortSignal.timeout(12000),redirect:"error"});
  ensure(r.ok,"stripe_read_failed"); return r.json()
};
const balance=await read('/v1/balance');
ensure(balance.livemode===false,'sandbox_required');
const hooks=await read('/v1/webhook_endpoints?limit=100');
const dest=await read('/v2/core/event_destinations?limit=100');
ensure(hooks.has_more===false&&dest.next_page_url===null&&hooks.data.concat(dest.data).every(x=>x.status==="disabled"),"no_external_webhooks_required");
console.log("QA24: Stripe test mode and no external routing verified");
