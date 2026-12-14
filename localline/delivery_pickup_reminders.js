const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const utilities = require('./utilities');
const { closedFulfillmentDates } = require('./delivery_holidays.json');

const api = 'https://localline.ca/api/backoffice/v2/';
const closedDates = new Set(closedFulfillmentDates);
const requestOptions = { timeout: 10000 };
const minute = 60_000;
const day = 24 * 60 * minute;
const pacific = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const displayDate = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC', weekday: 'long', month: 'short', day: 'numeric',
});
const weekdays = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

function numericId(value) {
  const id = String(value ?? '').trim();
  return /^[1-9]\d*$/.test(id) ? id : '';
}

function calendarDay(value) {
  const date = String(value ?? '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return NaN;
  const timestamp = Date.parse(date);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === date ? timestamp : NaN;
}

function pacificTime(value) {
  if (!Number.isFinite(value)) return NaN;
  const parts = Object.fromEntries(pacific.formatToParts(value).map(({ type, value }) => [type, value]));
  return calendarDay(`${parts.year}-${parts.month}-${parts.day}`) +
    (Number(parts.hour) * 60 + Number(parts.minute)) * minute;
}

function wallClock(value) {
  const match = /^(\d{2}):(\d{2})(?::00)?$/.exec(String(value || ''));
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return NaN;
  return (Number(match[1]) * 60 + Number(match[2])) * minute;
}

function pickupDayKey(value) {
  const date = utilities.parseFulfillmentDate(value);
  if (!date) return '';
  return new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())).toISOString().slice(0, 10);
}

function formatCutoff(cutoff) {
  const time = new Date(cutoff);
  const hour = time.getUTCHours();
  const minutes = time.getUTCMinutes();
  const clock = hour === 12 && minutes === 0
    ? 'noon'
    : `${hour % 12 || 12}:${String(minutes).padStart(2, '0')} ${hour < 12 ? 'a.m.' : 'p.m.'}`;
  return `${displayDate.format(time)} at ${clock}`;
}

function storefrontCutoff(entry, availability, store) {
  if (!store) return undefined;
  const cutoffValue = String(entry.cutoff_datetime || '');
  const cutoffInstant = /T\d{2}:\d{2}.*(?:Z|[+-]\d{2}:\d{2})$/.test(cutoffValue) ? Date.parse(cutoffValue) : NaN;
  const cutoff = pacificTime(cutoffInstant);
  if (store.store_operation_mode === 'manual') {
    return store.store_open === true ? (Number.isFinite(cutoff) ? cutoff : null) : undefined;
  }

  const schedules = store.schedule?.day_schedules;
  if (store.store_operation_mode !== 'schedule' || !Array.isArray(schedules)) return undefined;
  const byDay = new Map(schedules.map(schedule => [schedule.day, schedule]));
  // Local Line's future-order limit counts the first available ordering day as day one.
  const pickup = calendarDay(entry.available_date);
  const maxDays = availability.max_lead_days;
  const start = Number.isInteger(maxDays) && maxDays > 0 ? pickup - (maxDays - 1) * day : -Infinity;
  const end = Number.isFinite(cutoff) ? cutoff : pickup + day;
  const lastDay = Math.floor(end / day) * day;
  let latest = -Infinity;
  for (let date = lastDay; date >= Math.max(start - day, lastDay - 7 * day); date -= day) {
    const hours = byDay.get(weekdays[new Date(date).getUTCDay()]);
    if (hours?.is_open !== true) continue;
    const opens = hours.is_open_all_day ? 0 : wallClock(hours.open_time);
    let closes = hours.is_open_all_day ? day : wallClock(hours.close_time);
    if (closes < opens) closes += day;
    const lastPossibleOrder = Math.min(end, date + closes);
    if (lastPossibleOrder > Math.max(start, date + opens)) {
      latest = Math.max(latest, lastPossibleOrder);
    }
  }
  if (!Number.isFinite(latest)) return undefined;
  return Number.isFinite(cutoff) ? latest : null;
}

function pickupIsPublished(strategy, priceListId) {
  return strategy?.active === true && strategy.type === 'pickup' && Boolean(strategy.name?.trim()) &&
    strategy.price_lists?.some(list => numericId(list.price_list) === priceListId);
}

function findNextPickup(strategy, priceListId, after, store, now) {
  if (!pickupIsPublished(strategy, priceListId)) return null;
  const availability = strategy.availability;
  const entries = (availability?.available_dates || []).filter(entry =>
    Number.isFinite(calendarDay(entry?.available_date)) &&
    entry.available_date > after && !closedDates.has(entry.available_date)
  ).sort((a, b) => a.available_date.localeCompare(b.available_date));
  for (const entry of entries) {
    const cutoff = storefrontCutoff(entry, availability, store);
    if (cutoff === null || cutoff > now) {
      return { name: strategy.name.trim().replace(/\s+/g, ' '), date: entry.available_date, cutoff };
    }
  }
  return null;
}

function validSnapshot(value) {
  return value && typeof value.name === 'string' && value.name &&
    Number.isFinite(calendarDay(value.date)) && (value.cutoff === null || Number.isFinite(value.cutoff));
}

async function readSnapshot(file) {
  try {
    const value = JSON.parse(await fs.readFile(file, 'utf8'));
    return validSnapshot(value) ? value : null;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function saveSnapshot(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  try {
    await fs.writeFile(temporary, JSON.stringify(value) + '\n');
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.unlink(temporary).catch(() => {});
    throw error;
  }
}

async function confirmedPickup(file, strategy, priceListId, after, store, now) {
  const cached = await readSnapshot(file);
  const saved = cached && !closedDates.has(cached.date) ? cached : null;
  const today = Math.floor(now / day) * day;
  // Local Line's available_dates roll forward when ordering closes. Keep the last
  // confirmed result after that point so a reprint cannot silently skip a cycle.
  if (saved && now >= (saved.cutoff ?? calendarDay(saved.date) + day)) {
    const availability = strategy?.availability;
    const removed = availability?.type === 'custom' && Array.isArray(availability.custom_dates) &&
      !availability.custom_dates.includes(saved.date);
    const closed = store?.store_operation_mode === 'manual' && store.store_open !== true;
    if (calendarDay(saved.date) >= today && (removed || closed || !pickupIsPublished(strategy, priceListId))) {
      await saveSnapshot(file, null);
      return null;
    }
    const reopened = findNextPickup(strategy, priceListId, after, store, now);
    if (reopened?.date === saved.date && reopened.cutoff !== null) {
      await saveSnapshot(file, reopened);
      return reopened;
    }
    return saved;
  }
  if (!saved && calendarDay(after) < today) {
    if (cached) await saveSnapshot(file, null);
    return null;
  }
  const next = findNextPickup(strategy, priceListId, after, store, now);
  if (JSON.stringify(next) !== JSON.stringify(cached)) await saveSnapshot(file, next);
  return next;
}

async function fetchStrategies(get) {
  const strategies = new Map();
  let next = api + 'fulfillment-strategies/';
  while (next) {
    const page = await get(next);
    if (!Array.isArray(page?.results)) throw new Error('Missing Local Line fulfillment strategies.');
    for (const strategy of page.results) strategies.set(numericId(strategy.id), strategy);
    next = page.next;
  }
  return strategies;
}

async function orderIdentity(order, get) {
  const listedSiteId = numericId(order.pickupSiteId);
  const listedPriceListId = numericId(order.priceListId);
  if (listedSiteId && listedPriceListId) return { siteId: listedSiteId, priceListId: listedPriceListId };
  if (!numericId(order.id)) return null;
  const detail = await get(`${api}orders/${order.id}/`);
  const fulfillment = detail?.fulfillment;
  if (numericId(detail?.id) !== order.id ||
      fulfillment?.fulfillment_strategy_type !== 'pickup' || fulfillment.fulfillment_date !== order.pickupDate) return null;
  const siteId = numericId(fulfillment.fulfillment_strategy);
  const priceListId = numericId(detail.price_list);
  if (listedSiteId && listedSiteId !== siteId || listedPriceListId && listedPriceListId !== priceListId) return null;
  return siteId && priceListId ? { siteId, priceListId } : null;
}

async function loadPickupReminders(orders, {
  now = Date.now(),
  historyDirectory = path.join('data', 'delivery_pickup_reminders'),
} = {}) {
  const pickups = orders.filter(order => !order.homeDelivery && order.pickupDate &&
    (numericId(order.id) || numericId(order.pickupSiteId) && numericId(order.priceListId)));
  const reminders = new Map();
  if (!pickups.length) return reminders;

  try {
    const token = JSON.parse(await utilities.getAccessToken(requestOptions)).access;
    if (!token) throw new Error('Local Line authentication omitted its access token.');
    const get = url => {
      if (!url.startsWith(api)) throw new Error('Unexpected Local Line pagination URL.');
      return utilities.getJsonFromUrl(url, token, requestOptions);
    };
    const strategies = await fetchStrategies(get);
    const stores = new Map();
    const snapshots = new Map();
    let unavailable = 0;
    const localNow = pacificTime(now);

    // The export omits IDs on older CSVs. Bound detail reads and share each price
    // list and pickup snapshot across all members on that schedule.
    const batchSize = 6;
    for (let index = 0; index < pickups.length; index += batchSize) {
      await Promise.all(pickups.slice(index, index + batchSize).map(async order => {
        try {
          const identity = await orderIdentity(order, get);
          if (!identity) return;
          const { siteId, priceListId } = identity;
          const file = path.join(historyDirectory, order.pickupDate, `${siteId}-${priceListId}.json`);
          if (!snapshots.has(file)) {
            if (!stores.has(priceListId)) {
              stores.set(priceListId, get(`${api}price-lists/${priceListId}/store-schedule-settings/`));
            }
            snapshots.set(file, stores.get(priceListId).then(store =>
              confirmedPickup(file, strategies.get(siteId), priceListId, order.pickupDate, store, localNow)
            ));
          }
          const pickup = await snapshots.get(file);
          if (pickup) {
            const date = displayDate.format(calendarDay(pickup.date));
            reminders.set(order, [
              `Next pickup at Drop Site: ${pickup.name}`,
              pickup.cutoff === null ? date : `Order by ${formatCutoff(pickup.cutoff)} for pickup ${date}.`,
            ]);
          }
        } catch {
          unavailable++;
        }
      }));
    }

    if (unavailable) console.warn(`[delivery_orders] Pickup schedule could not be checked for ${unavailable} order(s).`);
  } catch (error) {
    console.warn(`[delivery_orders] Pickup schedules unavailable. ${error.code || error.name}.`);
  }
  return reminders;
}

module.exports = { loadPickupReminders, pickupDayKey };
