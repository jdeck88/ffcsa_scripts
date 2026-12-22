// Read-only reconciliation. The only POST is authentication; account data uses GET.
const fs = require('node:fs');
const path = require('node:path');
const axios = require('axios');
const fastcsv = require('fast-csv');
const { DateTime } = require('luxon');
const { creditAmount, readLedger, readAttempts } = require('./subscription_credits');

const BASE_URL = 'https://localline.ca/api/backoffice/v2/';

async function mapLimit(items, fn, limit = 4) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  }));
  return results;
}

async function readRows(file) {
  const stream = fs.createReadStream(file);
  const parser = stream.pipe(fastcsv.parse({ headers: headers => headers.map(h => h.replace(/^\uFEFF/, '')) }));
  stream.on('error', error => parser.destroy(error));
  const rows = [];
  for await (const row of parser) rows.push(row);
  return rows;
}

async function fetchTransactions(api, customerId) {
  const rows = [];
  let next = `customers/${customerId}/store-credit-transaction/?page_size=1000`;
  const seen = new Set();
  while (next) {
    const url = new URL(next, BASE_URL);
    if (url.origin !== new URL(BASE_URL).origin || !url.pathname.startsWith('/api/backoffice/v2/customers/')) {
      throw new Error('Unexpected credit-history pagination URL');
    }
    if (seen.has(url.href)) throw new Error('Credit-history pagination repeated a page');
    seen.add(url.href);
    const { data } = await api.get(url.href);
    if (!Array.isArray(data.results)) throw new Error(`Missing credit-history results for customer ${customerId}`);
    for (const transaction of data.results) {
      if (!Number.isSafeInteger(transaction.id) || !Number.isFinite(Number(transaction.amount)) ||
          !Number.isFinite(Date.parse(transaction.created_at)) || rows.some(row => row.id === transaction.id)) {
        throw new Error(`Invalid or repeated credit transaction for customer ${customerId}`);
      }
      rows.push(transaction);
    }
    if (!data.next && rows.length !== data.count) throw new Error(`Incomplete credit history for customer ${customerId}`);
    next = data.next;
  }
  return rows;
}

function classifyCredit(order, expected, ledgerEntry, transactions, attempt) {
  const opened = Date.parse(order.opened_at);
  if (!Number.isFinite(opened)) return { status: 'REVIEW_MISSING_OPEN_DATE', related: [] };
  const positive = transactions.filter(t => Number(t.amount) > 0);
  const linked = positive.filter(t => String(t.order_id) === String(order.id) ||
    new RegExp(`\\border[=: #]+${order.id}\\b`, 'i').test(t.note || ''));
  if (linked.length) {
    const total = linked.reduce((sum, t) => sum + Math.round(Number(t.amount) * 100), 0);
    if (total !== Math.round(expected * 100)) return { status: 'REVIEW_LINKED_AMOUNT', related: linked };
    return { status: ledgerEntry ? 'VERIFIED_CREDITED' : 'REVIEW_CREDIT_WITHOUT_LEDGER', related: linked };
  }
  const related = positive.filter(t => {
    const timestamp = Date.parse(t.created_at);
    if (!Number.isFinite(timestamp)) throw new Error(`Invalid credit timestamp for customer ${order.customer.id}`);
    return timestamp >= opened - 5 * 60 * 1000;
  });
  if (attempt && attempt.state !== 'REJECTED') return { status: 'REVIEW_CREDIT_ATTEMPT', related };
  if (ledgerEntry) {
    const matching = related.filter(t => Math.abs(Number(t.amount) - expected) < 0.005);
    return { status: matching.length ? 'RECORDED_WITH_LEGACY_CREDIT_EVIDENCE' : 'REVIEW_LEDGER_WITHOUT_CREDIT', related };
  }
  return { status: related.length ? 'REVIEW_UNLINKED_CREDIT' : 'VERIFIED_MISSING', related };
}

async function reconcile({ api, rows, ledger, attempts = new Map(), start, end }) {
  const grouped = new Map();
  for (const row of rows) {
    const id = String(row.Order || '').trim();
    if (!/^\d+$/.test(id)) throw new Error('Invalid or missing order number in source CSV');
    if (!grouped.has(id)) grouped.set(id, []);
    grouped.get(id).push(row);
  }
  const orders = await mapLimit([...grouped.keys()], async id => {
    const { data } = await api.get(`orders/${id}/`);
    if (String(data.id) !== id || !data.customer?.id || !Array.isArray(data.order_entries)) {
      throw new Error(`Invalid order response for ${id}`);
    }
    return data;
  });
  const candidates = orders.filter(o => o.order_entries.some(e => creditAmount(e.total_price) !== null));
  const customerIds = [...new Set(candidates.map(o => o.customer.id))];
  const histories = new Map(await mapLimit(customerIds, async id => [id, await fetchTransactions(api, id)]));
  const report = orders.map(order => {
    const source = grouped.get(String(order.id));
    const memberLines = order.order_entries.filter(e => creditAmount(e.total_price) !== null);
    const expected = memberLines.reduce((sum, e) => sum + creditAmount(e.total_price), 0);
    const recorded = ledger.get(String(order.id));
    const row = {
      order: order.id,
      customer_id: order.customer.id,
      customer: `${order.customer.first_name || ''} ${order.customer.last_name || ''}`.trim(),
      email: order.customer.email,
      opened_date: order.opened_at ? DateTime.fromISO(order.opened_at).setZone('America/Los_Angeles').toISODate() : '',
      payment_completed_date: order.payment?.completed_date || '',
      payment_status: order.payment?.status || '',
      order_status: order.status,
      products: order.order_entries.map(e => e.product_name).join('; '),
      expected_credit: expected,
      success_ledger: Boolean(recorded),
      ledger_amount: recorded?.amount ?? '',
      status: '',
      related_credit_ids: '',
      related_credit_amounts: '',
    };
    if (Number(order.price_list) !== 2719) row.status = 'REVIEW_PRICE_LIST';
    else if (!row.opened_date || row.opened_date < start || row.opened_date > end) row.status = 'OUTSIDE_OPENED_DATE_WINDOW';
    else if (!memberLines.length) row.status = 'EXCLUDED_NON_CREDIT_ITEM';
    else if (memberLines.length !== 1) row.status = 'REVIEW_MULTIPLE_CREDIT_LINES';
    else if (order.payment?.payment_strategy_name === 'SNAP') row.status = 'EXCLUDED_SNAP';
    else if (order.payment?.status !== 'PAID') row.status = order.payment?.status === 'AUTHORIZED' ? 'REVIEW_AUTHORIZED_ONLY' : 'UNPAID';
    else if (!['OPEN', 'CLOSED'].includes(order.status)) row.status = 'REVIEW_ORDER_STATUS';
    else if (!source.some(r => Number(r['Product ID']) === Number(memberLines[0].product) &&
        Math.abs(Number(r['Product Subtotal']) - Number(memberLines[0].total_price)) < 0.005)) row.status = 'REVIEW_EXPORT_CHANGED';
    else if (recorded && Math.abs(recorded.amount - expected) >= 0.005) row.status = 'REVIEW_LEDGER_AMOUNT';
    else {
      const result = classifyCredit(order, expected, recorded, histories.get(order.customer.id), attempts.get(String(order.id)));
      row.status = result.status;
      row.related_credit_ids = result.related.map(t => t.id).join('; ');
      row.related_credit_amounts = result.related.map(t => t.amount).join('; ');
    }
    return row;
  });
  return { report, orders, histories };
}

async function downloadOrders(api, start, end, outputDir) {
  const query = new URLSearchParams({ file_type: 'orders_list_view', send_to_email: 'false', direct: 'true',
    start_date: start, end_date: end, price_lists: '2719' });
  // Include all statuses so closed paid orders are also reviewed.
  const job = (await api.get(`orders/export/?${query}`)).data;
  if (!job.id) throw new Error('No order export ID returned');
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    const result = (await api.get(`export/${job.id}/`)).data;
    if (result.status === 'COMPLETE') {
      if (!result.file_path) throw new Error('Order export has no download path');
      const response = await axios.get(result.file_path, { timeout: 60000, responseType: 'arraybuffer' });
      const file = path.join(outputDir, 'orders_source.csv');
      fs.writeFileSync(file, response.data, { mode: 0o600 });
      return file;
    }
    if (result.status === 'FAILED') throw new Error('Order export failed');
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
  throw new Error('Order export timed out');
}

function csvCell(value) { return '"' + String(value ?? '').replace(/"/g, '""') + '"'; }

async function main(args) {
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!['--start', '--end', '--orders-csv', '--output-dir'].includes(args[i]) || !args[i + 1]) {
      throw new Error('Usage: node reconcile_subscription_credits.js --start YYYY-MM-DD --end YYYY-MM-DD [--orders-csv FILE] [--output-dir DIR]');
    }
    options[args[i].slice(2)] = args[i + 1];
  }
  const { start, end } = options;
  for (const date of [start, end]) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !DateTime.fromISO(date).isValid) throw new Error('Valid --start and --end dates are required');
  }
  if (start > end) throw new Error('--start must precede --end');
  const outputDir = path.resolve(options['output-dir'] || path.join(__dirname, 'data', `subscription_review_${new Date().toISOString().replace(/[:.]/g, '-')}`));
  fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 });
  const ledgerPath = path.join(__dirname, 'data', 'order_data_PRODUCTION_success.csv');
  const ledgerBefore = fs.readFileSync(ledgerPath, 'utf8');
  const ledger = readLedger(ledgerPath);
  const attemptsPath = path.join(__dirname, 'data', 'order_data_PRODUCTION_credit_attempts.jsonl');
  const attemptsBefore = fs.existsSync(attemptsPath) ? fs.readFileSync(attemptsPath, 'utf8') : '';
  const attempts = readAttempts(attemptsPath);
  require('dotenv').config({ path: path.join(__dirname, '.env') });
  const login = await axios.post(BASE_URL + 'token', { username: process.env.USERNAME, password: process.env.PASSWORD }, { timeout: 30000 });
  if (!login.data.access) throw new Error('Local Line authentication failed');
  const api = axios.create({ baseURL: BASE_URL, headers: { Authorization: `Bearer ${login.data.access}` }, timeout: 30000 });
  const source = options['orders-csv'] ? path.resolve(options['orders-csv']) : await downloadOrders(api, start, end, outputDir);
  const rows = await readRows(source);
  console.log(`Reviewing ${new Set(rows.map(r => r.Order)).size} membership-price-list orders using read-only requests...`);
  const result = await reconcile({ api, rows, ledger, attempts, start, end });
  if (fs.readFileSync(ledgerPath, 'utf8') !== ledgerBefore ||
      (fs.existsSync(attemptsPath) ? fs.readFileSync(attemptsPath, 'utf8') : '') !== attemptsBefore) {
    throw new Error('Processing ledgers changed during reconciliation; repeat while processing is paused');
  }
  const counts = {};
  for (const row of result.report) counts[row.status] = (counts[row.status] || 0) + 1;
  const missing = result.report.filter(r => r.status === 'VERIFIED_MISSING');
  const summary = { generated_at: new Date().toISOString(), start, end, source,
    reviewed_orders: result.report.length, counts, verified_missing_count: missing.length,
    verified_missing_total: missing.reduce((sum, row) => sum + row.expected_credit, 0),
    caveat: 'Legacy manual credits have no order reference. Unlinked positive credits require review; balances alone are not evidence of missing credits. No credits or ledgers were changed.' };
  const columns = Object.keys(result.report[0] || { order: '', status: '' });
  for (const [filename, data] of [['review.csv', result.report], ['verified_missing.csv', missing]]) {
    fs.writeFileSync(path.join(outputDir, filename), [columns.map(csvCell).join(','),
      ...data.map(row => columns.map(column => csvCell(row[column])).join(','))].join('\n') + '\n', { mode: 0o600 });
  }
  fs.writeFileSync(path.join(outputDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 });
  const evidence = {
    generated_at: summary.generated_at,
    orders: result.orders.map(o => ({ id: o.id, customer_id: o.customer.id, opened_at: o.opened_at,
      updated_at: o.updated_at, status: o.status, payment_status: o.payment?.status,
      payment_completed_date: o.payment?.completed_date, price_list: o.price_list,
      entries: o.order_entries.map(e => ({ product: e.product, product_name: e.product_name, total_price: e.total_price })) })),
    credit_histories: Object.fromEntries(result.histories),
  };
  fs.writeFileSync(path.join(outputDir, 'evidence.private.json'), JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify({ ...summary, output_dir: outputDir }, null, 2));
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  // Axios errors can contain credentials; print only the sanitized summary.
  console.error(`Reconciliation failed: ${error.response ? `HTTP ${error.response.status}` : error.message}`);
  process.exitCode = 1;
});

module.exports = { classifyCredit, reconcile, fetchTransactions, readRows, main };
