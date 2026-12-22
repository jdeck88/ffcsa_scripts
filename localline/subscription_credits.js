const fs = require('node:fs');
const axios = require('axios');

const CREDIT_SUBTOTALS = new Set([200, 300, 500, 86, 100, 150, 250, 120]);
const MATCHED_SUBTOTALS = new Set([86, 100, 150, 250]);

function creditAmount(subtotal) {
  const amount = Number(subtotal);
  if (!CREDIT_SUBTOTALS.has(amount)) return null;
  return MATCHED_SUBTOTALS.has(amount) ? amount * 2 : amount;
}

function readLedger(file, { allowMissing = false } = {}) {
  let content;
  try { content = fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (allowMissing && error.code === 'ENOENT') return new Map();
    throw error;
  }
  const entries = new Map();
  content.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    const [order, amount, email, subscription_date] = line.split(',').map(cell => cell.trim());
    if (!/^\d+$/.test(order) || !Number.isFinite(Number(amount)) || Number(amount) <= 0) {
      throw new Error(`Invalid subscription ledger row ${i + 1} in ${file}; processing stopped.`);
    }
    entries.set(order, { order, amount: Number(amount), email, subscription_date });
  });
  return entries;
}

function appendDurable(file, text) {
  const fd = fs.openSync(file, 'a', 0o600);
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

function writeEntryToCSV(file, entry) {
  for (const value of [entry.order, entry.amount, entry.email, entry.subscription_date]) {
    if (/[\r\n,]/.test(String(value ?? ''))) throw new Error('Invalid subscription ledger field');
  }
  appendDurable(file, `${entry.order},${entry.amount},${entry.email},${entry.subscription_date}\n`);
}

function readAttempts(file) {
  let content;
  try { content = fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return new Map();
    throw error;
  }
  const attempts = new Map();
  for (const line of content.split('\n').filter(line => line.trim())) {
    const attempt = JSON.parse(line);
    if (!/^\d+$/.test(String(attempt.order)) ||
        !['STARTED', 'CONFIRMED', 'REJECTED', 'LEDGERED'].includes(attempt.state)) {
      throw new Error('Invalid subscription credit attempt journal; manual review required.');
    }
    attempts.set(String(attempt.order), attempt);
  }
  return attempts;
}

async function storeCredit(customerID, amount, accessToken, order, { post = axios.post } = {}) {
  if (!Number.isSafeInteger(Number(customerID)) || Number(customerID) <= 0) {
    throw new Error('Invalid customerID. It must be a positive integer.');
  }
  if (!Number.isFinite(Number(amount)) || Number(amount) <= 0) throw new Error('Invalid credit amount.');
  if (!/^\d+$/.test(String(order))) throw new Error('Missing or invalid order number.');
  let response;
  try {
    response = await post(
      `https://localline.ca/api/backoffice/v2/customers/${Number(customerID)}/store-credit-transaction/`,
      { amount: Number(Number(amount).toFixed(2)), note: `automated monthly subscription addition; order=${order}` },
      { headers: { Authorization: `Bearer ${accessToken}` }, timeout: 30000, maxRedirects: 0, validateStatus: () => true }
    );
  } catch (cause) {
    // A lost response can follow a committed credit. Never retry it automatically.
    throw new Error(`Credit result for order ${order} is uncertain (${cause.code || 'network error'}); reconcile before retrying.`);
  }
  if (![200, 201, 204].includes(response.status)) {
    const error = new Error(`Credit request for order ${order} returned HTTP ${response.status}; no success recorded.`);
    error.definitelyRejected = [400, 401, 403, 404, 405, 422].includes(response.status);
    throw error;
  }
  return response.data;
}

async function processCreditEntries(entries, {
  environment, successFile, attemptsFile, accessToken, postCredit = storeCredit,
}) {
  const recorded = readLedger(successFile, { allowMissing: environment !== 'PRODUCTION' });
  const attempts = environment === 'PRODUCTION' ? readAttempts(attemptsFile) : new Map();
  let count = 0;
  for (const entry of entries) {
    const order = String(entry.order);
    if (recorded.has(order)) {
      entry.success = 'ENTERED';
      continue;
    }
    const amount = creditAmount(entry.amount);
    if (amount === null) throw new Error(`Unsupported subscription subtotal on order ${order}`);
    entry.amount = String(amount);
    if (environment !== 'PRODUCTION') {
      entry.success = 'PREVIEW';
      recorded.set(order, entry);
      count++;
      continue;
    }
    if (!Number.isSafeInteger(Number(entry.id)) || Number(entry.id) <= 0 || !/^\d+$/.test(order)) {
      throw new Error(`Order ${order} has an invalid customer or order ID; no credit requested.`);
    }
    const prior = attempts.get(order);
    if (prior && prior.state !== 'REJECTED') {
      throw new Error(`Order ${order} has an unresolved ${prior.state} attempt; reconcile before retrying.`);
    }
    const record = (state, transaction) => {
      const attempt = { order, customer_id: Number(entry.id), amount, state, at: new Date().toISOString() };
      if (Number.isSafeInteger(transaction?.id)) attempt.transaction_id = transaction.id;
      appendDurable(attemptsFile, JSON.stringify(attempt) + '\n');
      attempts.set(order, attempt);
    };
    // Persist the intent BEFORE the request. An interrupted request remains blocked.
    record('STARTED');
    let transaction;
    try { transaction = await postCredit(entry.id, amount, accessToken, order); }
    catch (error) {
      entry.success = 'FAIL';
      if (error.definitelyRejected) record('REJECTED');
      throw error;
    }
    record('CONFIRMED', transaction);
    writeEntryToCSV(successFile, entry);
    recorded.set(order, entry);
    record('LEDGERED', transaction);
    entry.success = 'SUCCESS';
    count++;
  }
  return count;
}

module.exports = { creditAmount, readLedger, readAttempts, writeEntryToCSV, storeCredit, processCreditEntries, appendDurable };
