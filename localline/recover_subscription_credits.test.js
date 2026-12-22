const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { recoverApproved, validateApproved } = require('./recover_subscription_credits');
const { readLedger, readAttempts } = require('./subscription_credits');

function fixture(t, subtotal = 200) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subscription-recovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const expected = subtotal === 100 ? 200 : subtotal;
  const order = { id: 123456, customer: { id: 946639, first_name: 'Test', last_name: 'Member',
    email: 'member@example.test', store_credit_balance: 5 }, price_list: 2719,
    opened_at: '2026-12-15T01:20:56Z', status: 'OPEN', payment: { status: 'PAID', completed_date: '2026-12-15' },
    order_entries: [{ product: 803702, product_name: 'Test Membership', total_price: subtotal }] };
  const state = { order, transactions: [], posts: 0 };
  const api = { get: async url => ({ data: url.startsWith('orders/') ? structuredClone(state.order) :
    { count: state.transactions.length, results: structuredClone(state.transactions), next: null } }) };
  const successFile = path.join(dir, 'success.csv');
  fs.writeFileSync(successFile, '');
  const pauseFile = path.join(dir, 'subscriptions.paused');
  fs.writeFileSync(pauseFile, 'paused');
  const outputDir = path.join(dir, 'recovery');
  fs.mkdirSync(outputDir);
  const options = { api, approved: [{ order: '123456', customer_id: '946639', expected_credit: String(expected), status: 'VERIFIED_MISSING' }],
    sourceRows: [{ Order: '123456', 'Product ID': '803702', 'Product Subtotal': String(subtotal) }],
    start: '2026-12-01', end: '2026-12-22', successFile, attemptsFile: path.join(dir, 'attempts.jsonl'),
    pauseFile, outputLog: path.join(dir, 'output.log'), outputDir, accessToken: 'test-token', apply: true,
    postCredit: async (customerId, amount, _token, orderId) => {
      assert.equal(Number(customerId), 946639);
      state.posts++;
      state.order.customer.store_credit_balance += amount;
      const transaction = { id: 888, amount, created_at: '2026-12-22T17:00:00Z', order_id: null,
        store_credit_balance: state.order.customer.store_credit_balance,
        note: `automated monthly subscription addition; order=${orderId}` };
      state.transactions.push(transaction);
      return transaction;
    },
  };
  return { options, state, dir };
}

test('requires an intact approved list with the original count and total', () => {
  const rows = [{ order: '123', customer_id: '456', expected_credit: '200', status: 'VERIFIED_MISSING' }];
  validateApproved(rows, { verified_missing_count: 1, verified_missing_total: 200 });
  assert.throws(() => validateApproved(rows, { verified_missing_count: 1, verified_missing_total: 300 }), /differs/);
  assert.throws(() => validateApproved([...rows, ...rows], { verified_missing_count: 2, verified_missing_total: 400 }), /duplicate/);
});

test('recovery preview verifies the list without writing credits or ledgers', async t => {
  const { options, state } = fixture(t);
  const result = await recoverApproved({ ...options, apply: false });
  assert.equal(result.state, 'PREVIEW');
  assert.equal(result.to_apply, 1);
  assert.equal(state.posts, 0);
  assert.equal(readLedger(options.successFile).size, 0);
  assert.equal(fs.existsSync(options.attemptsFile), false);
});

test('recovery uses the credit handler, verifies the transaction and updates durable logs', async t => {
  const { options, state } = fixture(t, 100);
  const result = await recoverApproved(options);
  assert.equal(result.state, 'COMPLETE');
  assert.equal(result.applied_count, 1);
  assert.equal(result.applied_total, 200);
  assert.equal(state.posts, 1);
  assert.equal(state.order.customer.store_credit_balance, 205);
  assert.equal(readLedger(options.successFile).get('123456').amount, 200);
  const attempt = readAttempts(options.attemptsFile).get('123456');
  assert.equal(attempt.state, 'LEDGERED');
  assert.equal(attempt.transaction_id, 888);
  assert.match(fs.readFileSync(options.outputLog, 'utf8'), /"transaction_id":888/);
  assert.match(fs.readFileSync(path.join(options.outputDir, 'results.csv'), 'utf8'), /APPLIED/);
});

test('repeating the approved recovery skips the already verified credit', async t => {
  const { options, state, dir } = fixture(t);
  await recoverApproved(options);
  const outputDir = path.join(dir, 'second-run');
  fs.mkdirSync(outputDir);
  const result = await recoverApproved({ ...options, outputDir });
  assert.equal(result.applied_count, 0);
  assert.equal(result.skipped_count, 1);
  assert.equal(state.posts, 1);
});

test('a credit added between preflight and application prevents another credit', async t => {
  const { options, state } = fixture(t);
  let reads = 0;
  const get = options.api.get;
  options.api.get = async url => {
    if (url.startsWith('orders/') && ++reads === 2) state.transactions.push({
      id: 999, amount: 200, created_at: '2026-12-22T16:00:00Z', order_id: null, note: 'manual recovery',
    });
    return get(url);
  };
  await assert.rejects(recoverApproved(options), /REVIEW_UNLINKED_CREDIT/);
  assert.equal(state.posts, 0);
  assert.equal(readLedger(options.successFile).size, 0);
});

test('an uncertain post-write verification does not enter success and blocks retries', async t => {
  const { options, state, dir } = fixture(t);
  const post = options.postCredit;
  options.postCredit = async (...args) => {
    const result = await post(...args);
    state.transactions[0].note = 'unlinked result';
    return result;
  };
  await assert.rejects(recoverApproved(options), /verification is uncertain/);
  assert.equal(readLedger(options.successFile).size, 0);
  assert.equal(readAttempts(options.attemptsFile).get('123456').state, 'STARTED');
  const outputDir = path.join(dir, 'retry');
  fs.mkdirSync(outputDir);
  await assert.rejects(recoverApproved({ ...options, outputDir }), /REVIEW_CREDIT_ATTEMPT/);
  assert.equal(state.posts, 1);
});

test('changed payment/customer data stops recovery before any credit', async t => {
  const { options, state } = fixture(t);
  state.order.payment.status = 'UNPAID';
  await assert.rejects(recoverApproved(options), /UNPAID/);
  assert.equal(state.posts, 0);
  state.order.payment.status = 'PAID';
  state.order.customer.id = 999;
  await assert.rejects(recoverApproved(options), /changed or needs review/);
  assert.equal(state.posts, 0);
});

test('requires the pause marker to remain in place', async t => {
  const { options, state } = fixture(t);
  fs.unlinkSync(options.pauseFile);
  await assert.rejects(recoverApproved(options), /must remain paused/);
  assert.equal(state.posts, 0);
});
