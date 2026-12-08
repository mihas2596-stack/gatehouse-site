import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';

assert.equal(process.env.VERCEL_ENV, 'preview', 'Test preview required');
assert.equal(process.env.VERCEL_GIT_COMMIT_REF, 'qa/booking-block-one-receipt', 'Dedicated QA branch required');
const key = process.env.STRIPE_SECRET_KEY;
assert.ok(key?.startsWith('sk_test_'), 'Test Stripe key required');

async function read(path, query = {}) {
  const url = new URL('/v1/' + path, 'https://api.stripe.com');
  url.search = new URLSearchParams(query).toString();
  const result = await fetch(url, { method: 'GET', redirect: 'error', headers: { Authorization: 'Bearer ' + key } });
  assert.ok(result.ok, 'Read-only Stripe check returned HTTP ' + result.status);
  return result.json();
}

async function list(path, query) {
  const result = await read(path, { ...query, limit: '100' });
  assert.equal(result.has_more, false, 'Incomplete list');
  assert.ok(result.data.every(item => item.livemode === false), 'Test objects required');
  return result.data;
}

const account = await read('balance');
assert.equal(account.livemode, false, 'Test account required');
const receipts = [];
for (const name of ['checkout', '3ds']) {
  const customers = await list('customers', { email: 'blockone-dec08-' + name + '@example.test' });
  assert.equal(customers.length, 1, 'Expected exactly one synthetic customer per case');
  const customer = customers[0].id;
  const sessions = await list('checkout/sessions', { customer });
  for (const session of sessions.filter(item => item.mode === 'setup' && item.status === 'complete' && item.setup_intent)) {
    const attempts = await list('setup_attempts', { setup_intent:session.setup_intent });
    const declines = attempts.filter(item => item.setup_error?.code === 'card_declined');
    const passed = attempts.filter(item => {
      const auth = item.payment_method_details?.card?.three_d_secure;
      return item.status === 'succeeded' && auth?.result === 'authenticated' && auth.authentication_flow === 'challenge';
    });
    receipts.push({
      declinedCard: declines.length > 0,
      authenticatedChallenge: passed.length > 0,
      declinedThenAuthenticated: passed.some(success => declines.some(fail => fail.created <= success.created)),
    });
  }
}
const check = {
  completedSetups: receipts.length,
  declinedCard: receipts.some(item => item.declinedCard),
  authenticatedChallenge: receipts.some(item => item.authenticatedChallenge),
  declinedThenAuthenticatedInOneSetup: receipts.some(item => item.declinedThenAuthenticated),
};
console.log('Read-only test Checkout history', JSON.stringify(check));
await writeFile('dist/booking-attempts-receipt.json', JSON.stringify(check));
assert.ok(check.declinedCard && check.authenticatedChallenge, 'Both declined card and authenticated challenge required');
