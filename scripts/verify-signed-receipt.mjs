// Temporary Preview build check. Only the event receipt table in gatehouse-test is reachable.
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';

const branch = 'work/temporary-signed-receipt-2026-12-04';
const baseUrl = 'https://prsrymygmmpqwvzdmeuz.supabase.co';
const eventType = 'readiness.noop';
const writer = console.log;
const result = {};
let step = 'configuration';
try {
  assert.equal(process.env.VERCEL_ENV, 'preview');
  assert.equal(process.env.VERCEL_GIT_COMMIT_REF, branch);
  assert.equal(process.env.SUPABASE_URL, baseUrl);
  assert.ok(process.env.SUPABASE_SERVICE_ROLE_KEY);
  assert.match(process.env.VERCEL_GIT_COMMIT_SHA || '', /^[a-f0-9]{40}$/);
  const eventId = 'evt_gatehouse_receipt_test_' + process.env.VERCEL_GIT_COMMIT_SHA;
  const receiptUrl = baseUrl + '/rest/v1/gh_webhook_events';
  const headers = { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + process.env.SUPABASE_SERVICE_ROLE_KEY };
  // This test uses no real Stripe credentials or API. Use an ephemeral secret, not the Vercel secret.
  process.env.STRIPE_SECRET_KEY = 'sk_test_local_unused_fixture';
  const secret = 'whsec_' + randomBytes(32).toString('hex');
  process.env.STRIPE_WEBHOOK_SECRET = secret;
  const realFetch = globalThis.fetch.bind(globalThis);
  let reads = 0, writes = 0, denied = false;
  globalThis.fetch = async (input, init = {}) => {
    try {
      if (!(typeof input === 'string' || input instanceof URL)) throw new Error();
      const url = new URL(String(input));
      if (url.origin + url.pathname !== receiptUrl || url.username || url.password) throw new Error();
      const method = init.method || 'GET';
      if (method === 'GET') {
        if (url.searchParams.get('source') !== 'eq.stripe' || url.searchParams.get('event_id') !== 'eq.' + eventId ||
            [...url.searchParams.keys()].some(k => !['source','event_id','select','limit'].includes(k))) throw new Error();
        reads++;
      } else if (method === 'POST') {
        if (writes || url.search) throw new Error();
        const item = JSON.parse(init.body);
        if (item.source !== 'stripe' || item.event_id !== eventId || item.event_type !== eventType ||
            Object.keys(item).length !== 3) throw new Error();
        writes++;
      } else throw new Error();
    } catch {
      denied = true;
      throw new Error('request blocked');
    }
    return realFetch(input, {...init, redirect:'error', signal:AbortSignal.timeout(15000)});
  };
  // No accidental logging of upstream error messages, response bodies, headers, or private configuration.
  console.error = console.warn = console.log = () => {};
  async function rows() {
    const url = new URL(receiptUrl);
    url.search = new URLSearchParams({source:'eq.stripe', event_id:'eq.' + eventId, select:'source,event_id,event_type', limit:'2'}).toString();
    const response = await fetch(url, {headers});
    assert.equal(response.status, 200);
    return response.json();
  }
  const firstHandler = (await import('../.receipt-handler.mjs?instance=first')).default;
  async function deliver(handler, name, {offset=0, corrupt=false, live=false} = {}) {
    const raw = JSON.stringify({id:eventId,type:eventType,livemode:live,data:{object:{}}});
    const t = Math.floor(Date.now()/1000) + offset;
    const sig = createHmac('sha256', secret).update(t + '.' + raw).digest('hex');
    const req = Readable.from([Buffer.from(raw)]);
    req.method='POST';
    req.headers={'stripe-signature':'t=' + t + ',v1=' + (corrupt ? '0'.repeat(64) : sig)};
    const res = { code:0, data:null, status(code) {this.code=code;return this;}, json(data){this.data=data;} };
    await handler(req,res);
    result[name]=res.code;
    return res;
  }
  step='initial receipt lookup';
  assert.equal((await rows()).length,0);
  step='negative signature tests';
  const beforeReads=reads;
  const bad = await deliver(firstHandler,'bad_signature',{corrupt:true});
  const stale = await deliver(firstHandler,'expired_signature',{offset:-3600});
  const mismatch = await deliver(firstHandler,'mode_mismatch',{live:true});
  assert.equal(bad.code,400); assert.equal(bad.data.error,'invalid_signature');
  assert.equal(stale.code,400); assert.equal(stale.data.error,'invalid_signature');
  assert.equal(mismatch.code,400); assert.equal(mismatch.data.error,'livemode_mismatch');
  assert.equal(reads,beforeReads); assert.equal(writes,0);
  step='test-signed delivery';
  const first = await deliver(firstHandler,'valid_signature');
  assert.equal(first.code,200); assert.equal(first.data.ok,true); assert.notEqual(first.data.deduped,true);
  const receipt = {source:'stripe',event_id:eventId,event_type:eventType};
  assert.deepEqual(await rows(),[receipt]);
  step='cold-instance replay';
  const freshHandler = (await import('../.receipt-handler.mjs?instance=replay')).default;
  assert.notEqual(freshHandler, firstHandler);
  const beforeReplayReads=reads;
  const replay = await deliver(freshHandler,'replay');
  assert.equal(replay.code,200); assert.equal(replay.data.deduped,true);
  assert.equal(reads,beforeReplayReads+1); assert.equal(writes,1);
  assert.deepEqual(await rows(),[receipt]);
  assert.equal(denied,false);
  writer('GATEHOUSE_RECEIPT '+JSON.stringify({...result,verified:true,rows:1,cold_replay_deduped:true,event_id:eventId,external_stripe_requests:0,actual_email_sends:0}));
} catch {
  writer('GATEHOUSE_RECEIPT '+JSON.stringify({verified:false,step,...result}));
  process.exitCode=1;
}
