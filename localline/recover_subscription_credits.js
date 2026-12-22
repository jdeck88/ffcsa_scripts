const fs = require('node:fs');
const path = require('node:path');
const axios = require('axios');
const { creditAmount, readLedger, readAttempts, processCreditEntries, storeCredit, appendDurable } = require('./subscription_credits');
const { readRows, reconcile, fetchTransactions } = require('./reconcile_subscription_credits');

const BASE_URL = 'https://localline.ca/api/backoffice/v2/';
const ALREADY_CREDITED = new Set(['VERIFIED_CREDITED', 'RECORDED_WITH_LEGACY_CREDIT_EVIDENCE']);

function writeCSV(file, rows, columns = Object.keys(rows[0] || { order: '', status: '' })) {
  const cell = value => '"' + String(value ?? '').replace(/"/g, '""') + '"';
  fs.writeFileSync(file, [columns.map(cell).join(','), ...rows.map(row => columns.map(c => cell(row[c])).join(','))].join('\n') + '\n', { mode: 0o600 });
}

function validateApproved(approved, summary) {
  const ids = new Set();
  for (const row of approved) {
    if (row.status !== 'VERIFIED_MISSING' || !/^\d+$/.test(String(row.order)) || ids.has(String(row.order)) ||
        !Number.isSafeInteger(Number(row.customer_id)) || Number(row.customer_id) <= 0 ||
        !Number.isFinite(Number(row.expected_credit)) || Number(row.expected_credit) <= 0) {
      throw new Error('Approved missing-credit list is invalid or contains duplicate orders');
    }
    ids.add(String(row.order));
  }
  const total = approved.reduce((sum, row) => sum + Math.round(Number(row.expected_credit) * 100), 0);
  if (approved.length !== summary.verified_missing_count || total !== Math.round(summary.verified_missing_total * 100)) {
    throw new Error('Approved list count or total differs from the original review summary');
  }
}

function validateCurrent(approved, current) {
  if (!current || String(current.customer_id) !== String(approved.customer_id) ||
      Math.abs(Number(current.expected_credit) - Number(approved.expected_credit)) >= 0.005 ||
      current.payment_status !== 'PAID' || !['VERIFIED_MISSING', ...ALREADY_CREDITED].includes(current.status)) {
    throw new Error(`Order ${approved.order} changed or needs review (${current?.status || 'not found'}); recovery stopped.`);
  }
}

async function recoverApproved({ api, approved, sourceRows, start, end, successFile, attemptsFile,
  outputDir, pauseFile, outputLog, accessToken, apply = false, postCredit = storeCredit, onProgress = () => {} }) {
  const assertPaused = () => {
    if (!fs.existsSync(pauseFile)) throw new Error('Subscription processing must remain paused during recovery');
  };
  assertPaused();
  const allowed = new Set(approved.map(row => String(row.order)));
  const source = sourceRows.filter(row => allowed.has(String(row.Order)));
  if (new Set(source.map(row => String(row.Order))).size !== allowed.size) throw new Error('Approved orders are missing from the original export');
  const preflight = await reconcile({ api, rows: source, ledger: readLedger(successFile), attempts: readAttempts(attemptsFile), start, end });
  const currentById = new Map(preflight.report.map(row => [String(row.order), row]));
  for (const row of approved) validateCurrent(row, currentById.get(String(row.order)));
  writeCSV(path.join(outputDir, 'preflight.csv'), preflight.report);
  if (!apply) return { state: 'PREVIEW', approved_count: approved.length, to_apply: preflight.report.filter(r => r.status === 'VERIFIED_MISSING').length };

  const results = [];
  const started = new Date().toISOString();
  const persist = (state, error) => {
    const summary = { started_at: started, updated_at: new Date().toISOString(), state,
      approved_count: approved.length, applied_count: results.filter(r => r.status === 'APPLIED').length,
      skipped_count: results.filter(r => r.status === 'ALREADY_CREDITED').length,
      applied_total: results.filter(r => r.status === 'APPLIED').reduce((sum, r) => sum + r.credit_amount, 0),
      remaining_count: approved.length - results.length, ...(error ? { error } : {}) };
    const file = path.join(outputDir, 'summary.json');
    fs.writeFileSync(file + '.tmp', JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
    writeCSV(path.join(outputDir, 'results.csv'), results);
    return summary;
  };
  persist('RUNNING');
  try {
    for (const approvedRow of approved) {
      assertPaused();
      const orderId = String(approvedRow.order);
      // Repeat the check immediately before each write, using fresh ledgers/history.
      const fresh = await reconcile({ api, rows: source.filter(row => String(row.Order) === orderId),
        ledger: readLedger(successFile), attempts: readAttempts(attemptsFile), start, end });
      const current = fresh.report[0];
      validateCurrent(approvedRow, current);
      const order = fresh.orders[0];
      const result = { order: orderId, customer_id: order.customer.id, customer: current.customer,
        email: current.email, credit_amount: Number(approvedRow.expected_credit),
        balance_before: order.customer.store_credit_balance ?? '', balance_after: '',
        transaction_id: '', status: '', completed_at: '' };
      if (ALREADY_CREDITED.has(current.status)) {
        result.status = 'ALREADY_CREDITED';
        result.transaction_id = current.related_credit_ids;
      } else {
        const lines = order.order_entries.filter(line => creditAmount(line.total_price) !== null);
        if (lines.length !== 1 || creditAmount(lines[0].total_price) !== result.credit_amount) throw new Error(`Order ${orderId} has changed credit terms`);
        const entry = { order: orderId, id: order.customer.id, email: order.customer.email,
          amount: String(lines[0].total_price), subscription_date: current.opened_date };
        let confirmed;
        await processCreditEntries([entry], { environment: 'PRODUCTION', successFile, attemptsFile, accessToken,
          postCredit: async (customerId, amount, token, sourceOrder) => {
            const response = await postCredit(customerId, amount, token, sourceOrder);
            const transactions = await fetchTransactions(api, customerId);
            const note = `automated monthly subscription addition; order=${sourceOrder}`;
            const matches = transactions.filter(t => t.note === note && Number(t.amount) > 0);
            if (matches.length !== 1 || Math.abs(Number(matches[0].amount) - amount) >= 0.005 ||
                (response?.id != null && Number(response.id) !== matches[0].id)) {
              throw new Error(`Order ${sourceOrder}: credit request returned but transaction verification is uncertain; reconcile before retrying`);
            }
            confirmed = matches[0];
            return confirmed;
          },
        });
        if (entry.success !== 'SUCCESS' || !confirmed) throw new Error(`Order ${orderId} was not confirmed as credited`);
        result.status = 'APPLIED';
        result.transaction_id = confirmed.id;
        result.balance_after = confirmed.store_credit_balance ?? '';
      }
      result.completed_at = new Date().toISOString();
      results.push(result);
      appendDurable(path.join(outputDir, 'results.jsonl'), JSON.stringify(result) + '\n');
      appendDurable(outputLog, '[subscription recovery] ' + JSON.stringify(result) + '\n');
      persist('RUNNING');
      onProgress({ completed: results.length, total: approved.length, ...result });
    }
    return persist('COMPLETE');
  } catch (error) {
    persist('STOPPED', error.response ? `HTTP ${error.response.status}` : error.message);
    throw error;
  }
}

async function main(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--apply') options.apply = true;
    else if (['--review-dir', '--output-dir'].includes(args[i]) && args[i + 1]) options[args[i].slice(2)] = args[++i];
    else throw new Error('Usage: node recover_subscription_credits.js --review-dir DIR [--output-dir DIR] [--apply]');
  }
  if (!options['review-dir']) throw new Error('--review-dir is required');
  const reviewDir = path.resolve(options['review-dir']);
  const summary = JSON.parse(fs.readFileSync(path.join(reviewDir, 'summary.json'), 'utf8'));
  const approved = await readRows(path.join(reviewDir, 'verified_missing.csv'));
  validateApproved(approved, summary);
  const sourceRows = await readRows(path.join(reviewDir, 'orders_source.csv'));
  const dataDir = path.join(__dirname, 'data');
  const pauseFile = path.join(dataDir, 'subscriptions.paused');
  if (!fs.existsSync(pauseFile)) throw new Error('Subscription processing must be paused first');
  const outputDir = path.resolve(options['output-dir'] || path.join(dataDir, `subscription_recovery_${new Date().toISOString().replace(/[:.]/g, '-')}`));
  if (fs.existsSync(path.join(outputDir, 'summary.json'))) throw new Error('Use a new recovery output directory to preserve previous evidence');
  fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 });
  const lock = path.join(dataDir, 'subscriptions.lock');
  fs.mkdirSync(lock);
  try {
    const successFile = path.join(dataDir, 'order_data_PRODUCTION_success.csv');
    const attemptsFile = path.join(dataDir, 'order_data_PRODUCTION_credit_attempts.jsonl');
    for (const file of [successFile, attemptsFile, path.join(dataDir, 'order_data_PRODUCTION_fail.csv')]) {
      if (fs.existsSync(file)) fs.copyFileSync(file, path.join(outputDir, path.basename(file) + '.before'), fs.constants.COPYFILE_EXCL);
    }
    fs.copyFileSync(path.join(reviewDir, 'verified_missing.csv'), path.join(outputDir, 'approved_missing.csv'), fs.constants.COPYFILE_EXCL);
    require('dotenv').config({ path: path.join(__dirname, '.env') });
    if (process.env.ENVIRONMENT !== 'PRODUCTION') throw new Error('Recovery requires the existing PRODUCTION environment');
    const login = await axios.post(BASE_URL + 'token', { username: process.env.USERNAME, password: process.env.PASSWORD }, { timeout: 30000 });
    if (!login.data.access) throw new Error('Local Line authentication failed');
    const api = axios.create({ baseURL: BASE_URL, headers: { Authorization: `Bearer ${login.data.access}` }, timeout: 30000 });
    const result = await recoverApproved({ api, approved, sourceRows, start: summary.start, end: summary.end,
      successFile, attemptsFile, outputDir, pauseFile, outputLog: path.join(dataDir, 'output.log'),
      accessToken: login.data.access, apply: Boolean(options.apply),
      onProgress: row => console.log(`${row.completed}/${row.total} ${row.status}: order ${row.order}, credit $${row.credit_amount}, transaction ${row.transaction_id}`),
    });
    console.log(JSON.stringify({ ...result, output_dir: outputDir }, null, 2));
  } finally { fs.rmdirSync(lock); }
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(`Recovery stopped: ${error.response ? `HTTP ${error.response.status}` : error.message}`);
  process.exitCode = 1;
});

module.exports = { recoverApproved, validateApproved, validateCurrent, main };
