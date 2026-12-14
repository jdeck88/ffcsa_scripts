const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const utilities = require('./utilities');
const { loadPickupReminders, pickupDayKey } = require('./delivery_pickup_reminders');

const pickupDate = '2026-12-12';
const beforeCutoffs = Date.parse('2026-12-10T18:00:00Z');

function strategy(id, name, dates, fields = {}) {
  return {
    id, name, active: true, type: 'pickup', price_lists: [{ price_list: 10 }],
    availability: {
      max_lead_days: 7,
      available_dates: dates.map(([available_date, cutoff_datetime]) => ({ available_date, cutoff_datetime })),
    },
    ...fields,
  };
}

function order(id, pickupSiteId, fields = {}) {
  return { id, pickupSiteId, priceListId: '10', pickupDate, homeDelivery: false, ...fields };
}

async function setup(t, strategies, overrides = {}) {
  const historyDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'ffcsa-pickup-reminders-'));
  t.after(() => fs.rm(historyDirectory, { recursive: true, force: true }));
  const requests = [];
  t.mock.method(utilities, 'getAccessToken', async () => '{"access":"test"}');
  t.mock.method(utilities, 'getJsonFromUrl', async url => {
    const pathname = new URL(url).pathname;
    requests.push(pathname);
    if (Object.hasOwn(overrides, pathname)) return overrides[pathname];
    if (pathname.endsWith('/fulfillment-strategies/')) return { results: strategies, next: null };
    if (pathname.endsWith('/price-lists/10/store-schedule-settings/')) {
      return { price_list: 10, store_operation_mode: 'manual', store_open: true };
    }
    throw new Error('Unexpected Local Line request');
  });
  return {
    historyDirectory,
    requests,
    load: (orders, now = beforeCutoffs) => loadPickupReminders(orders, { historyDirectory, now }),
  };
}

test('uses the order site ID, published dates, and each site’s cutoff', async t => {
  const orders = [order('100', '1'), order('101', '2', { pickupDate: '2026-12-15' }), order('102', '3'),
    order('103', '4'), order('104', '1', { homeDelivery: true }), order('105', '5'), order('106', '6'),
    order('107', '7', { pickupDate: '2026-12-11' })];
  const { load, requests } = await setup(t, [
    strategy(1, 'PSU Farmers Market', [
      ['2026-12-19', '2026-12-16T23:59:00-08:00'],
      ['2026-12-12', '2026-12-09T23:59:00-08:00'],
    ]),
    strategy(2, 'Farm - Tuesday', [
      ['2026-12-15', '2026-12-13T23:59:00-08:00'],
      ['2026-12-29', '2026-12-27T23:59:00-08:00'],
    ]),
    strategy(3, 'Skipped Week Fixture', [
      ['2026-12-26', '2026-12-24T14:00:00-08:00'],
      ['2027-01-02', '2026-12-31T14:00:00-08:00'],
    ]),
    strategy(4, 'River Market', [['2026-12-20', null]]),
    strategy(5, 'Closed Market', [['2026-12-20', '2026-12-19T11:20:00-08:00']], { active: false }),
    strategy(6, 'Different Basket', [['2026-12-20', '2026-12-19T11:20:00-08:00']], { price_lists: [{ price_list: 20 }] }),
    strategy(7, 'Farm - Friday', [['2026-12-18', '2026-12-16T23:59:00-08:00']]),
  ]);
  const reminders = await load(orders);
  assert.deepEqual(reminders.get(orders[0]), [
    'Next pickup at Drop Site: PSU Farmers Market', 'Order by Wednesday, Dec 16 at 11:59 p.m. for pickup Saturday, Dec 19.',
  ]);
  assert.deepEqual(reminders.get(orders[1]), [
    'Next pickup at Drop Site: Farm - Tuesday', 'Order by Sunday, Dec 27 at 11:59 p.m. for pickup Tuesday, Dec 29.',
  ]);
  assert.deepEqual(reminders.get(orders[2]), [
    'Next pickup at Drop Site: Skipped Week Fixture', 'Order by Thursday, Dec 31 at 2:00 p.m. for pickup Saturday, Jan 2.',
  ]);
  assert.deepEqual(reminders.get(orders[3]), ['Next pickup at Drop Site: River Market', 'Sunday, Dec 20']);
  assert.deepEqual(reminders.get(orders[7]), [
    'Next pickup at Drop Site: Farm - Friday', 'Order by Wednesday, Dec 16 at 11:59 p.m. for pickup Friday, Dec 18.',
  ]);
  assert.equal(reminders.size, 5);
  assert.equal(requests.filter(pathname => pathname.includes('store-schedule')).length, 1);
  assert.equal(pickupDayKey('12 Dec 2026'), pickupDate);
});

test('matches legacy CSVs through Local Line order detail and applies earlier store closing hours', async t => {
  const legacy = order('101', '', { priceListId: '' });
  const changed = order('102', '', { priceListId: '' });
  const { load } = await setup(t, [
    strategy(1, 'Farm Friday', [['2026-12-18', '2026-12-16T23:59:00-08:00']]),
  ], {
    '/api/backoffice/v2/orders/101/': {
      id: 101, price_list: 10,
      fulfillment: { fulfillment_strategy_type: 'pickup', fulfillment_strategy: 1, fulfillment_date: pickupDate },
    },
    '/api/backoffice/v2/orders/102/': {
      id: 102, price_list: 10,
      fulfillment: { fulfillment_strategy_type: 'pickup', fulfillment_strategy: 1, fulfillment_date: '2026-12-13' },
    },
    '/api/backoffice/v2/price-lists/10/store-schedule-settings/': {
      price_list: 10, store_operation_mode: 'schedule', is_store_open: false,
      schedule: { day_schedules: [{
        day: 'wednesday', is_open: true, is_open_all_day: false, open_time: '10:00', close_time: '13:30',
      }] },
    },
  });
  const reminders = await load([legacy, changed]);
  assert.deepEqual(reminders.get(legacy), [
    'Next pickup at Drop Site: Farm Friday', 'Order by Wednesday, Dec 16 at 1:30 p.m. for pickup Friday, Dec 18.',
  ]);
  assert.equal(reminders.size, 1);
});

test('updates a changed pickup before cutoff and keeps the saved date on reprints', async t => {
  const first = strategy(1, 'Skipped Week Fixture', [['2026-12-19', '2026-12-16T23:59:00-08:00']]);
  const { load } = await setup(t, [first]);
  const printed = order('100', '1');
  assert.match((await load([printed])).get(printed)[1], /Dec 19\.$/);

  first.availability.available_dates = [
    { available_date: '2027-01-02', cutoff_datetime: '2026-12-30T23:59:00-08:00' },
  ];
  const updated = await load([printed], Date.parse('2026-12-14T18:00:00Z'));
  assert.match(updated.get(printed)[1], /Jan 2\.$/);

  first.availability.available_dates = [
    { available_date: '2027-01-09', cutoff_datetime: '2027-01-06T23:59:00-08:00' },
  ];
  const historical = order('101', '1', { pickupDate: '2026-12-05' });
  const reprinted = await load([printed, historical], Date.parse('2026-12-31T18:00:00Z'));
  assert.deepEqual(reprinted.get(printed), updated.get(printed));
  assert.equal(reprinted.has(historical), false);
});

test('skips a cutoff that already passed and omits an explicitly cancelled saved pickup', async t => {
  const site = strategy(1, 'Custom Market', [
    ['2026-12-13', '2026-12-12T18:00:00-08:00'],
    ['2026-12-20', '2026-12-19T18:00:00-08:00'],
  ]);
  site.availability.type = 'custom';
  site.availability.custom_dates = ['2026-12-13', '2026-12-20'];
  const printed = order('100', '1');
  const { load } = await setup(t, [site], {
    '/api/backoffice/v2/price-lists/10/store-schedule-settings/': {
      price_list: 10, store_operation_mode: 'schedule',
      schedule: { day_schedules: [{
        day: 'saturday', is_open: true, is_open_all_day: false, open_time: '08:00', close_time: '12:00',
      }] },
    },
  });
  const initial = await load([printed], Date.parse('2026-12-12T21:00:00Z'));
  assert.match(initial.get(printed)[1], /Order by Saturday, Dec 19 at noon for pickup Sunday, Dec 20/);

  site.availability.custom_dates = [];
  site.availability.available_dates = [];
  const cancelled = await load([printed], Date.parse('2026-12-19T21:00:00Z'));
  assert.equal(cancelled.has(printed), false);
});

test('uses a newly extended cutoff when Local Line reopens the same pickup', async t => {
  const site = strategy(1, 'Farmers Market', [['2026-12-19', '2026-12-16T12:00:00-08:00']]);
  const printed = order('100', '1');
  const { load } = await setup(t, [site]);
  const initial = await load([printed]);
  assert.match(initial.get(printed)[1], /Wednesday, Dec 16 at noon/);

  site.availability.available_dates[0].cutoff_datetime = '2026-12-17T18:30:00-08:00';
  const reopened = await load([printed], Date.parse('2026-12-17T18:00:00Z'));
  assert.match(reopened.get(printed)[1], /Thursday, Dec 17 at 6:30 p.m. for pickup Saturday, Dec 19/);
});

test('skips the three holiday closures and invalidates a saved closed date', async t => {
  const friday = order('100', '1', { pickupDate: '2026-12-18' });
  const saturday = order('101', '2', { pickupDate: '2026-12-19' });
  const tuesday = order('102', '3', { pickupDate: '2026-12-15' });
  const { load, historyDirectory } = await setup(t, [
    strategy(1, 'Farm - Friday', [
      ['2026-12-25', '2026-12-23T23:59:00-08:00'],
      ['2027-01-01', '2026-12-30T23:59:00-08:00'],
    ]),
    strategy(2, 'PSU Farmers Market', [
      ['2026-12-26', '2026-12-23T23:59:00-08:00'],
      ['2027-01-02', '2026-12-30T23:59:00-08:00'],
    ]),
    strategy(3, 'Farm - Tuesday', [
      ['2026-12-22', '2026-12-20T23:59:00-08:00'],
      ['2026-12-29', '2026-12-27T23:59:00-08:00'],
    ]),
  ]);
  const folder = path.join(historyDirectory, friday.pickupDate);
  await fs.mkdir(folder);
  const saved = path.join(folder, '1-10.json');
  await fs.writeFile(saved, JSON.stringify({
    name: 'Farm - Friday', date: '2026-12-25', cutoff: Date.UTC(2026, 11, 23, 23, 59),
  }));

  const reminders = await load([friday, saturday, tuesday], Date.parse('2026-12-15T18:00:00Z'));
  assert.match(reminders.get(friday)[1], /Wednesday, Dec 30 at 11:59 p.m. for pickup Friday, Jan 1/);
  assert.match(reminders.get(saturday)[1], /Wednesday, Dec 30 at 11:59 p.m. for pickup Saturday, Jan 2/);
  assert.match(reminders.get(tuesday)[1], /Sunday, Dec 27 at 11:59 p.m. for pickup Tuesday, Dec 29/);
  assert.equal(JSON.parse(await fs.readFile(saved, 'utf8')).date, '2027-01-01');
});
