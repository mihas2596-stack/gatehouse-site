// Temporary human-operated Stripe TEST preview. Do not merge.
import { createHmac } from 'node:crypto';
export const sandboxBid = '5c7ab4ff-1bf3-4f21-a336-aa32203e4dae';
export const sandboxName = 'Gatehouse Sandbox';
export const sandboxEmail = 'checkout-readiness-dec04-2026@example.test';
export const sandboxRequest = 'a1713dba-d4d4-41bb-aba7-2bdc9b3c6e84';
const expectedBranch = 'work/temporary-manual-checkout-20261204';
const dbOrigin = 'https://prsrymygmmpqwvzdmeuz.supabase.co';
const stripeOrigin = 'https://api.stripe.com';
const realFetch = globalThis.fetch.bind(globalThis);
const dateLimit = Date.parse('2026-12-11T00:00:00Z');
const denied = () => { throw new Error('Manual sandbox operation unavailable'); };
const must = (v: unknown): void => { if (!v) denied(); };
type Row = Record<string, any>;
function testEnv() {
  const requireConfig = (ok: unknown, category: string) => { if (!ok) throw new Error('Manual checkout requires ' + category); };
  requireConfig(process.env.VERCEL_ENV === 'preview' && process.env.VERCEL_GIT_COMMIT_REF === expectedBranch, 'the designated Preview branch');
  requireConfig(process.env.SUPABASE_URL === dbOrigin && !!process.env.SUPABASE_SERVICE_ROLE_KEY && !!process.env.ADMIN_TOKEN, 'the isolated Gatehouse test database configuration');
  requireConfig(process.env.STRIPE_SECRET_KEY?.startsWith('sk_test_') && process.env.STRIPE_PUBLISHABLE_KEY?.startsWith('pk_test_'), 'Stripe test credentials');
  requireConfig(['', 'disabled', 'off'].includes(process.env.SMS_MODE ?? '') && Date.now() < dateLimit, 'disabled SMS and an unexpired test window');
}
const stripeHeaders = () => ({Authorization: 'Bearer ' + process.env.STRIPE_SECRET_KEY});
async function getTest(path: string, headers: Record<string,string> = {}): Promise<Row> {
  testEnv();
  const response = await realFetch(stripeOrigin + path, {headers:{...stripeHeaders(), ...headers},redirect:'error',signal:AbortSignal.timeout(8000)});
  must(response.ok);
  return await response.json() as Row;
}
function customerMatches(c: Row) {
  return c.livemode === false && c.email === sandboxEmail && c.metadata?.gh_booking_id === sandboxBid;
}
async function checkCustomer(id: string) {
  must(/^cus_[a-zA-Z0-9]+$/.test(id));
  must(customerMatches(await getTest('/v1/customers/' + id)));
}
async function checkSession(id: string) {
  must(/^cs_test_[A-Za-z0-9]+$/.test(id));
  const session = await getTest('/v1/checkout/sessions/' + id);
  must(session.livemode === false && session.mode === 'setup' && session.client_reference_id === sandboxBid);
  await checkCustomer(session.customer);
}
async function checkVisit(id: string) {
  must(/^[0-9a-f-]{36}$/i.test(id));
  const query = new URLSearchParams({id:'eq.'+id, booking_id:'eq.'+sandboxBid, client_email:'eq.'+sandboxEmail, is_test:'eq.true', select:'id',limit:'1'});
  const key=process.env.SUPABASE_SERVICE_ROLE_KEY!;
  const response=await realFetch(dbOrigin+'/rest/v1/gh_visits?'+query,{headers:{apikey:key,Authorization:'Bearer '+key},redirect:'error',signal:AbortSignal.timeout(8000)});
  must(response.ok); const rows=await response.json() as Row[];
  must(rows.length === 1 && rows[0].id === id);
}
async function guarded(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  testEnv();
  must(!(input instanceof Request));
  const url = new URL(String(input));
  const method = (init.method || 'GET').toUpperCase(), path = url.pathname;
  if (url.origin === 'https://api.resend.com') {
    must(path === '/emails' && method === 'POST');
    const body = JSON.parse(String(init.body)) as Row;
    const recipients=[body.to,body.cc,body.bcc].flat(2).filter(Boolean);
    must(recipients.length > 0 && recipients.every(x=>x===sandboxEmail || x==='owner-sandbox@example.test'));
    return Response.json({id:crypto.randomUUID()});
  }
  if (url.origin === dbOrigin) {
    const table = path.slice('/rest/v1/'.length);
    must(path.startsWith('/rest/v1/') && ['gh_visits','gh_events'].includes(table));
    if (method === 'GET') {
      if (table==='gh_visits' && url.searchParams.has('visit_date') && !url.searchParams.has('booking_id')) {
        url.searchParams.set('client_email','eq.'+sandboxEmail);
        url.searchParams.set('is_test','eq.true');
      } else if (url.searchParams.get('booking_id') !== 'eq.'+sandboxBid) {
        const id=url.searchParams.get('visit_id');
        must(table==='gh_events' && id?.startsWith('eq.'));
        await checkVisit(id!.slice(3));
      }
    } else if (method === 'POST') {
      const item=JSON.parse(String(init.body)) as Row;
      must(item.booking_id===sandboxBid);
      if (table==='gh_visits') {
        must(item.client_name===sandboxName && item.client_email===sandboxEmail && item.status==='requested' && item.visit_no===1);
        init={...init, body:JSON.stringify({...item,is_test:true})};
      } else {
        must(typeof item.visit_id==='string');
        await checkVisit(item.visit_id);
      }
    } else if (method==='PATCH' && table==='gh_visits') {
      must(url.searchParams.get('booking_id')==='eq.'+sandboxBid);
      const item=JSON.parse(String(init.body)) as Row;
      must(item.stripe_customer_id && Object.keys(item).every(k=>['stripe_customer_id','updated_at'].includes(k)));
      await checkCustomer(item.stripe_customer_id);
    } else denied();
  } else if (url.origin === stripeOrigin) {
    must(new Headers(init.headers).get('authorization') === stripeHeaders().Authorization);
    const p = new URLSearchParams(String(init.body ?? ''));
    if (method === 'GET') {
      if (path === '/v1/customers/search') must([`metadata['gh_booking_id']:'${sandboxBid}'`,`email:'${sandboxEmail}'`].includes(url.searchParams.get('query') || ''));
      else if (path === '/v1/customers') must(url.searchParams.get('email') === sandboxEmail);
      else if (/^\/v1\/customers\/cus_[A-Za-z0-9]+\/payment_methods$/.test(path)) await checkCustomer(path.split('/')[3]);
      else if (path === '/v1/payment_methods') await checkCustomer(url.searchParams.get('customer') || '');
      else if (/^\/v1\/customers\/cus_[A-Za-z0-9]+$/.test(path)) await checkCustomer(path.split('/')[3]);
      else if (/^\/v1\/checkout\/sessions\/cs_test_[A-Za-z0-9]+$/.test(path)) await checkSession(path.split('/')[4]);
      else if (/^\/v1\/(setup_intents\/seti_|payment_methods\/pm_)[A-Za-z0-9]+$/.test(path)) {
        const object = await getTest(path);
        must(object.livemode === false); await checkCustomer(object.customer);
      } else denied();
    } else {
      must(method === 'POST');
      if (path === '/v1/customers') {
        must(p.get('email') === sandboxEmail && p.get('name') === sandboxName && p.get('metadata[gh_booking_id]') === sandboxBid);
      } else if (path === '/v1/checkout/sessions') {
        must(p.get('mode') === 'setup' && p.get('client_reference_id') === sandboxBid && p.get('metadata[gh_booking_id]') === sandboxBid);
        for (const key of ['success_url', 'cancel_url']) {
          const redirect = new URL(p.get(key) || '');
          const hosts = [process.env.VERCEL_URL,process.env.VERCEL_BRANCH_URL].filter(Boolean);
          must(hosts.some(host => redirect.origin === 'https://' + host) && redirect.pathname === '/save-card');
        }
        await checkCustomer(p.get('customer') || '');
      } else if (/^\/v1\/customers\/cus_[A-Za-z0-9]+$/.test(path)) {
        await checkCustomer(path.split('/')[3]);
        must([...p.keys()].every(k => ['metadata[gh_card_email_sent]', 'metadata[gh_card_email_id]', 'metadata[gh_payment_method]', 'metadata[gh_state]'].includes(k)));
      } else denied();
    }
  } else denied();
  return await realFetch(url,{...init,redirect:'error',signal:init.signal || AbortSignal.timeout(8000)});
}
export async function ready() {
  testEnv();
  process.env.BOOKING_LINK_SECRET = createHmac('sha256',process.env.ADMIN_TOKEN!).update('manual-checkout-20261204').digest('hex');
  process.env.RESEND_API_KEY = 'manual_test_local_mail_sink';
  process.env.OWNER_NOTIFICATION_EMAIL = 'owner-sandbox@example.test';
  globalThis.fetch = guarded;
  const [balance, webhooks, destinations] = await Promise.all([
    getTest('/v1/balance'), getTest('/v1/webhook_endpoints?limit=100'),
    getTest('/v2/core/event_destinations?limit=100',{'Stripe-Version':'2026-11-18.endive'})
  ]);
  must(balance.livemode === false && webhooks.has_more === false && Array.isArray(webhooks.data) && webhooks.data.every((x:Row)=>x.status === 'disabled'));
  must(destinations.next_page_url === null && Array.isArray(destinations.data) && destinations.data.every((x:Row)=>x.status === 'disabled'));
}
