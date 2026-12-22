const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { creditAmount, readLedger, readAttempts, storeCredit, processCreditEntries } = require('./subscription_credits');
const { classifyCredit, fetchTransactions, reconcile } = require('./reconcile_subscription_credits');
const { run } = require('./subscriptions');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'subscription-credit-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const successFile = path.join(directory, 'success.csv');
  const attemptsFile = path.join(directory, 'attempts.jsonl');
  fs.writeFileSync(successFile, '');
  return { environment: 'PRODUCTION', successFile, attemptsFile, accessToken: 'test-token' };
}
function entry(order = '11145169', amount = '200') {
  return { order, id: 946639, amount, email: 'member@example.test', subscription_date: '14 Dec 2026' };
}

test('preserves subscription amounts, matching contributions, and excluded membership fee', () => {
  for (const [subtotal, expected] of [[200, 200], [300, 300], [500, 500], [86, 172], [100, 200], [150, 300], [250, 500], [120, 120]]) {
    assert.equal(creditAmount(String(subtotal)), expected);
  }
  assert.equal(creditAmount(50), null);
});

test('awaits the confirmed API response before appending success', async t => {
  const options = fixture(t);
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  const member = entry();
  const processing = processCreditEntries([member], { ...options, postCredit: async (id, amount, token, order) => {
    assert.deepEqual([id, amount, token, order], [946639, 200, 'test-token', '11145169']);
    await promise;
  } });
  assert.equal(fs.readFileSync(options.successFile, 'utf8'), '');
  assert.equal(readAttempts(options.attemptsFile).get(member.order).state, 'STARTED');
  resolve();
  assert.equal(await processing, 1);
  assert.equal(readLedger(options.successFile).get(member.order).amount, 200);
  assert.equal(readAttempts(options.attemptsFile).get(member.order).state, 'LEDGERED');
  assert.equal(member.success, 'SUCCESS');
});

for (const status of [400, 401, 403, 422, 429, 500, 502, 202]) {
  test(`HTTP ${status} never records success`, async t => {
    const options = fixture(t);
    const postCredit = (id, amount, token, order) => storeCredit(id, amount, token, order, {
      post: async () => ({ status, data: { detail: 'failure' } }),
    });
    await assert.rejects(processCreditEntries([entry()], { ...options, postCredit }), new RegExp(`HTTP ${status}`));
    assert.equal(readLedger(options.successFile).size, 0);
    const attempt = readAttempts(options.attemptsFile).get(entry().order);
    assert.equal(attempt.state, [400, 401, 403, 422].includes(status) ? 'REJECTED' : 'STARTED');
  });
}

test('a lost API response is blocked on the following run', async t => {
  const options = fixture(t);
  await assert.rejects(processCreditEntries([entry()], { ...options,
    postCredit: (id, amount, token, order) => storeCredit(id, amount, token, order, {
      post: async () => { throw Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }); },
    }),
  }), /uncertain/);
  let requests = 0;
  await assert.rejects(processCreditEntries([entry()], { ...options, postCredit: async () => { requests++; } }), /unresolved STARTED/);
  assert.equal(requests, 0);
  assert.equal(readLedger(options.successFile).size, 0);
});

test('ledger write failure after a confirmed credit blocks another credit', async t => {
  const options = fixture(t);
  const backup = options.successFile + '.backup';
  await assert.rejects(processCreditEntries([entry()], { ...options, postCredit: async () => {
    fs.renameSync(options.successFile, backup);
    fs.mkdirSync(options.successFile);
  } }), /EISDIR/);
  fs.rmdirSync(options.successFile);
  fs.renameSync(backup, options.successFile);
  assert.equal(readAttempts(options.attemptsFile).get(entry().order).state, 'CONFIRMED');
  let requests = 0;
  await assert.rejects(processCreditEntries([entry()], { ...options, postCredit: async () => { requests++; } }), /unresolved CONFIRMED/);
  assert.equal(requests, 0);
});

test('duplicate export rows and already recorded orders are credited once', async t => {
  const options = fixture(t);
  let requests = 0;
  const postCredit = async () => { requests++; };
  assert.equal(await processCreditEntries([entry(), entry()], { ...options, postCredit }), 1);
  assert.equal(await processCreditEntries([entry()], { ...options, postCredit }), 0);
  assert.equal(requests, 1);
  assert.equal(readLedger(options.successFile).size, 1);
});

test('credits are sent serially', async t => {
  const options = fixture(t);
  let active = 0;
  const orders = [];
  await processCreditEntries([entry('100'), entry('101')], { ...options, postCredit: async (_id, _amount, _token, order) => {
    assert.equal(active++, 0);
    await new Promise(resolve => setImmediate(resolve));
    orders.push(order);
    active--;
  } });
  assert.deepEqual(orders, ['100', '101']);
});

test('missing/corrupt ledgers and invalid customer IDs stop before a request', async t => {
  const options = fixture(t);
  let requests = 0;
  const postCredit = async () => { requests++; };
  fs.writeFileSync(options.successFile, 'not-a-ledger\n');
  await assert.rejects(processCreditEntries([entry()], { ...options, postCredit }), /Invalid subscription ledger/);
  fs.unlinkSync(options.successFile);
  await assert.rejects(processCreditEntries([entry()], { ...options, postCredit }), /ENOENT/);
  fs.writeFileSync(options.successFile, '');
  await assert.rejects(processCreditEntries([{ ...entry(), id: '' }], { ...options, postCredit }), /invalid customer/);
  assert.equal(requests, 0);
});

test('development preview makes no requests and writes no ledgers', async t => {
  const options = fixture(t);
  const member = entry('123', '150');
  await processCreditEntries([member], { ...options, environment: 'DEVELOPMENT',
    postCredit: async () => { throw new Error('preview must not request credit'); },
  });
  assert.equal(member.amount, '300');
  assert.equal(member.success, 'PREVIEW');
  assert.equal(readLedger(options.successFile).size, 0);
  assert.equal(fs.existsSync(options.attemptsFile), false);
});

test('a successful request includes its order reference and has a timeout', async () => {
  const result = await storeCredit(946639, 200, 'test-token', '11145169', { post: async (url, body, options) => {
    assert.match(url, /customers\/946639\/store-credit-transaction\/$/);
    assert.deepEqual(body, { amount: 200, note: 'automated monthly subscription addition; order=11145169' });
    assert.equal(options.timeout, 30000);
    assert.equal(options.maxRedirects, 0);
    return { status: 201, data: { id: 123 } };
  } });
  assert.equal(result.id, 123);
});

function reportFixture(t) {
  const options = fixture(t);
  options.dataDir = path.dirname(options.successFile);
  options.successFile = path.join(options.dataDir, 'order_data_PRODUCTION_success.csv');
  fs.writeFileSync(options.successFile, '');
  const source = path.join(options.dataDir, 'orders.csv');
  fs.writeFileSync(source, [
    'Order,Date,Customer,Email,Product,Product Subtotal,Payment Status,Payment Method',
    '11145169,14 Dec 2026,Member,member@example.test,Forager CSA Membership,200.00,PAID,LocalPay',
  ].join('\n'));
  return { options, source };
}

test('the integrated report rejects a failed credit and leaves success empty', async t => {
  const { options, source } = reportFixture(t);
  await assert.rejects(run(source, [{ id: 946639, email: 'member@example.test' }], '2026-12-22', '2026-12-14', 'test-token', {
    ...options, postCredit: async () => { throw new Error('simulated credit failure'); },
  }), /simulated credit failure/);
  assert.equal(readLedger(options.successFile).size, 0);
});

test('the integrated report records a confirmed credit and finishes its PDF', async t => {
  const { options, source } = reportFixture(t);
  let requests = 0;
  const result = await run(source, [{ id: 946639, email: ' MEMBER@example.test ' }], '2026-12-22', '2026-12-14', 'test-token', {
    ...options, postCredit: async () => { requests++; },
  });
  assert.equal(requests, 1);
  assert.equal(result.count, 1);
  assert.equal(readLedger(options.successFile).size, 1);
  assert.match(result.body_text, /SUCCESS/);
  assert.equal(fs.readFileSync(result.pdf_file).subarray(0, 5).toString(), '%PDF-');
});

test('ambiguous email matches stop the whole batch before requesting credit', async t => {
  const { options, source } = reportFixture(t);
  let requests = 0;
  await assert.rejects(run(source, [
    { id: 946639, email: 'member@example.test' }, { id: 123, email: 'Member@example.test' },
  ], '2026-12-22', '2026-12-14', 'test-token', { ...options, postCredit: async () => { requests++; } }), /no unique customer match/);
  assert.equal(requests, 0);
});

const order = { id: 11145169, customer: { id: 946639 }, opened_at: '2026-12-15T01:20:56Z' };
const transaction = { id: 10, amount: 200, created_at: '2026-12-15T13:30:00Z', order_id: null, note: 'automated monthly subscription addition' };

test('reconciliation verifies missing credit using history rather than balance', () => {
  assert.equal(classifyCredit(order, 200, undefined, []).status, 'VERIFIED_MISSING');
  assert.equal(classifyCredit(order, 200, undefined, [{ ...transaction, created_at: '2026-11-15T13:30:00Z' }]).status, 'VERIFIED_MISSING');
  assert.equal(classifyCredit(order, 200, undefined, [transaction]).status, 'REVIEW_UNLINKED_CREDIT');
  assert.equal(classifyCredit(order, 200, { amount: 200 }, []).status, 'REVIEW_LEDGER_WITHOUT_CREDIT');
  assert.equal(classifyCredit(order, 200, { amount: 200 }, [transaction]).status, 'RECORDED_WITH_LEGACY_CREDIT_EVIDENCE');
  assert.equal(classifyCredit(order, 200, undefined, [], { state: 'STARTED' }).status, 'REVIEW_CREDIT_ATTEMPT');
});

test('only an explicit order reference verifies an individual credit', () => {
  const linked = { ...transaction, note: 'automated monthly subscription addition; order=11145169' };
  assert.equal(classifyCredit(order, 200, { amount: 200 }, [linked]).status, 'VERIFIED_CREDITED');
  assert.equal(classifyCredit(order, 200, undefined, [linked]).status, 'REVIEW_CREDIT_WITHOUT_LEDGER');
  assert.equal(classifyCredit(order, 200, { amount: 200 }, [{ ...linked, amount: 100 }]).status, 'REVIEW_LINKED_AMOUNT');
  assert.equal(classifyCredit(order, 200, undefined, [{ ...linked, note: linked.note + '0' }]).status, 'REVIEW_UNLINKED_CREDIT');
});

test('reads every credit-history page and rejects incomplete history', async () => {
  let calls = 0;
  const api = { get: async () => ({ data: ++calls === 1 ?
    { count: 2, results: [transaction], next: '/api/backoffice/v2/customers/946639/store-credit-transaction/?page=2' } :
    { count: 2, results: [{ ...transaction, id: 11 }], next: null } }) };
  assert.equal((await fetchTransactions(api, 946639)).length, 2);
  await assert.rejects(fetchTransactions({ get: async () => ({ data: { count: 2, results: [], next: null } }) }, 946639), /Incomplete credit history/);
});

test('reconciliation excludes the fee and verifies paid membership against live order details', async () => {
  const paid = { ...order, price_list: 2719, status: 'OPEN', payment: { status: 'PAID', completed_date: '2026-12-15' },
    order_entries: [{ product: 803702, product_name: 'Forager CSA Membership', total_price: 200 }] };
  const fee = { ...paid, id: 11145186, order_entries: [{ product: 1048444, product_name: 'Membership Fee', total_price: 50 }] };
  const api = { get: async url => ({ data: url.startsWith('orders/') ?
    (url.includes(String(paid.id)) ? paid : fee) : { count: 0, results: [], next: null } }) };
  const result = await reconcile({ api, rows: [
    { Order: String(paid.id), 'Product ID': '803702', 'Product Subtotal': '200.00' },
    { Order: String(fee.id), 'Product ID': '1048444', 'Product Subtotal': '50.00' },
  ], ledger: new Map(), start: '2026-12-14', end: '2026-12-22' });
  assert.deepEqual(result.report.map(r => [r.order, r.status, r.expected_credit]), [
    [11145169, 'VERIFIED_MISSING', 200], [11145186, 'EXCLUDED_NON_CREDIT_ITEM', 0],
  ]);
});
