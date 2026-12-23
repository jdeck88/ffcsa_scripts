FFCSA Local Line Scripts
========================

This folder contains the scripts that generate FFCSA operational reports from the Local Line API. Most scripts are run via cron using `run.sh`, which sets up Node via NVM and writes logs to `localline/data/output.log`.

Important notes
- Run `delivery_orders.js` first when running a batch manually; it downloads the orders CSV used by other reports.
- Most scripts rely on `utilities.js` for Local Line auth, downloads, and email sending.

Historical vendor prices
------------------------
`order_pricing.js` supplies vendor costing to `vendors.js`, `monthly_vendors.js`,
`weekly_report.js`, and `publish_dashboard_auto26.js`. It fetches each selected
order once and uses the order entry's saved `package_unit_price` multiplied by
`quantity_to_charge`. It does not look up current catalog prices, round weights
to whole units, or substitute customer prices for missing vendor prices.

For example, three salamis ordered at a $20 base price and two ordered at $15
cost $90. The vendor PDF lists the two prices separately. Customer sales remain
the saved order totals, including their price-list adjustments. Price changes
to the catalog do not reprice earlier orders. Explicit edits to an order are
reflected on the next run.

For Full Farm CSA boxes, the fulfillment sheets use the saved base price on each
component. Local Line's component `price` is the component total **per box**, not
the unit price. The existing report scopes are retained: fulfillment sheets add
component quantities for source vendors, while monthly/weekly sales summaries
cost the parent order lines. This change does not reallocate bundle sales or
replace parent box costs with component costs in those summaries.

Order exports and fetched order details are checked for matching product/package
subtotals. In `vendors.js`, a missing historical price or invalid quantity withholds
the affected vendor's entire report; unaffected vendors still receive theirs.
Full Farm CSA boxes link the parent vendor and component suppliers: linked
vendors are withheld together so no fulfillment sheet has incomplete quantities.
Unknown vendors, API failures, and mismatched exports still stop the entire run
because the affected vendors cannot be established reliably. Monthly/weekly
financial summaries and dashboard backfills remain all-or-nothing.
Details appear in `<orders-file>_pricing_review.csv`, including the affected vendor.
The consolidated email and PDF use the consistent title
"FFCSA Reports: All Vendor Data for YYYY-MM-DD", using the fulfillment date.
The PDF starts with an alphabetical table of contents,
page numbers, and a highlighted "Emailed" badge only for reports successfully
sent directly to vendors. Unsent reports have a blank email-status column.
An explanation appears below the contents. There is no separate page listing
reports not emailed; delivery problems remain in the run log. Withheld reports appear
in the contents with a dash for their page number; available vendor sheets remain
included regardless of email status. Pricing review details appear on a separate
page only when needed. Test and dry runs do not earn Emailed badges.
The email body is simply: "Please see the attached file. Reports are generated
twice per week in advance of fulfillment dates." The review
CSV is attached to the consolidated email. Individual email failures do not
prevent later vendors from receiving their reports. Any incomplete run sets a
nonzero Node exit code; `--dry-run` writes artifacts without sending emails.
Rerunning sends all eligible vendors again, including prior successes.
For a missing vendor assignment, assign the product's vendor in Local Line,
then rerun `vendors.js`; it downloads fresh orders and products automatically.
Local Line can retain a blank vendor on an existing order after its product is
corrected. When the saved order vendor is blank, `vendors.js` uses the vendor
from the fresh product export, matched by product ID. Existing order vendor
assignments and saved prices are preserved. Unresolved vendors still stop the report.
A saved price of $0 is valid. Weighted box components without an explicit charge
quantity require review; their cost is not guessed from the customer price.
Meat sides, side deposits, side delivery fees, and side payments have no vendor
cost and are excluded from vendor fulfillment sheets and vendor sales/cost
summaries. Entries are identified by the whole word `side` or `sides` in their
product name, or a category of `Side`, `Sides`, `Meat Side`, or `Meat Sides`.
Generic `Delivery Fee` and `Split payments` entries are also excluded when the
same order contains an explicitly identified side entry. Other products in a
mixed order retain normal vendor-price validation. Excluded entries remain in
the order exports, reconciliation checks, and pricing snapshots; their customer
charges are not substituted for vendor costs. Vendor runs log the excluded count.
Packing and customer balance/spending reports retain their existing behavior.

Vendor fulfillment sheets exclude negative custom credits that have no product,
package, vendor assignment, or saved vendor cost. These financial adjustments stay
in the raw order export, reconciliation, and immutable pricing snapshots. The run
log identifies every excluded credit; actual replacement products remain on the
vendor sheets. Monthly and weekly financial reporting retain their existing
validation of these entries.

Each fetched order's pricing data is preserved in `data/order_price_history/`
as an immutable version identified by its contents. These files exclude customer
contact information. Correcting an order creates another version; rerunning an
unchanged order leaves its version intact. Keep this directory in server backups.
The reports no longer refresh dated `products_YYYY-MM-DD.xlsx` files for costing.
Existing product snapshots are left in place. `vendors.js` uses a current product
export to resolve component vendor names and missing order vendor names, not prices.

New summary CSVs include `PricingBasis=order-package-unit-price-v1`. Weekly report
and dashboard readers flag older summaries and leave those costs unavailable
until rebuilt. Replaced summary CSVs are archived in `data/vendor_summary_history/`.
Already emailed PDFs and already published Sheets are not changed automatically.

Run from this folder:

```sh
# Run regression tests without network access or email.
node --test order_pricing.test.js

# Generate local vendor artifacts without sending email.
node vendors.js --dry-run

# Preview a specific Tuesday/Wednesday fulfillment window after correcting an issue.
FULFILLMENT_DATE_START=2026-09-29 FULFILLMENT_DATE_END=2026-09-30 node vendors.js --dry-run

# Send the vendor reports for that same window.
FULFILLMENT_DATE_START=2026-09-29 FULFILLMENT_DATE_END=2026-09-30 node vendors.js

# Rebuild August 2026 monthly artifacts without email (date selects prior month).
node monthly_vendors.js 2026-09-01 --dry-run

# Rebuild missing/legacy weekly summaries and make a local PDF.
node weekly_report.js /tmp/sales_kpi26.csv /tmp/weekly_report.pdf --backfill-vendor-weeks

# Rebuild missing/legacy weekly summaries and preview the dashboard locally.
node publish_dashboard_auto26.js --backfill-vendor-weeks --dry-run
```

The monthly report downloads a fresh product table to fill missing vendor names
on saved orders. Existing order vendor names and historical prices are preserved.
The PDF ends with NOTES listing any recovered vendor assignments. The date
argument selects the prior month; use `2026-10-01` for September 2026.

These reporting commands make read-only Local Line API requests. The two
`--dry-run` report modes still write local exports and reports. Rebuilding many
weeks takes longer because saved order details are fetched individually, with
at most four order requests in flight. Existing order-selection filters (such
as `status=OPEN`) remain in effect when rebuilding historical periods.

Manual dispositions (Frozen/Dairy/Tote overrides)
- File: `localline/manual_dispositions.json`
- Keys: Product ID or Product name (from the orders CSV `Product` column). Matching is case-insensitive and uses substring matching.
- Values: `Frozen`, `Dairy`, `Tote`
- Used by: `checklists.js` (packlists + manifests), `delivery_orders.js` (delivery orders PDF), `optimaroute.js` (optimaroute.xlsx)
- Purpose: override missing/incorrect `Packing Tag` values in Local Line exports
- After editing, rerun the report(s) to apply changes

Example:
```
{
  "1023667": "Frozen",
  "Breakfast Bundle": "Frozen"
}
```

Running manually
- Most scripts are executed as `node <script>.js` from this folder.
- For date-specific runs, edit the script’s date config near the bottom (e.g. `fullfillmentDateObject` or `utilities.getNextFullfillmentDate()`).

Subscription credits and reconciliation
--------------------------------------
`subscriptions.js` checks `data/subscriptions.paused` before making any API calls.
While that file exists, scheduled subscription runs exit without processing or
emailing. The cron entries can remain scheduled. Leave the pause in place until
the credit recovery has been reviewed and approved.

Credit requests run serially. An order enters the success CSV only after a
confirmed HTTP response. Development runs preview credits without writing success
entries. Orders already in the success CSV are skipped, including repeat rows in
one export. Missing/unreadable production ledgers stop processing.

Before a production request, the processor durably appends a `STARTED` record to
`data/order_data_PRODUCTION_credit_attempts.jsonl`. It then records `CONFIRMED`
after the API response and `LEDGERED` after the success CSV is written. Timeouts,
server errors, interrupted requests, and failed ledger writes leave an unresolved
attempt that blocks automatic retries for that order. Definitive API rejections
record `REJECTED` and remain eligible for a later retry. New credit notes include
the source order number. Keep the attempt journal in server backups alongside the
success ledger; never remove it to force a retry.

`data/subscriptions.lock` prevents overlapping processor runs. An interrupted
process may leave the lock directory behind. Check that no processor is still
running and reconcile pending attempts before removing a stale lock.

Run the read-only review from this folder:

```sh
node reconcile_subscription_credits.js --start 2026-12-01 --end 2026-12-22
node --test subscription_credits.test.js
```

The review downloads a membership-price-list export with all order statuses,
checks saved order details and every page of customer credit history, and compares
them with the production success ledger and attempt journal. It writes private
local reports under `data/subscription_review_<timestamp>/`: `review.csv`,
`verified_missing.csv`, `summary.json`, the source export, and an evidence snapshot.
It never posts credits, edits ledgers, or sends emails. `--orders-csv FILE` reuses
an export for the same date window; `--output-dir DIR` sets the report directory.

`VERIFIED_MISSING` means the paid eligible order has no success-ledger entry,
unresolved credit attempt, explicit order credit, or positive credit since it
opened (allowing five minutes of clock skew). Older manual credits have no order
reference. Unlinked positive credits require review; a matching legacy amount
plus a ledger entry is labeled `RECORDED_WITH_LEGACY_CREDIT_EVIDENCE`, rather than
an exact order match. Review all other `REVIEW_*` statuses individually. Current
balances alone cannot establish whether a credit was applied and spent.

The existing credit amounts and matching contributions are preserved. The
separate $50 membership fee is excluded. The processor still accepts `AUTHORIZED`
payments; reconciliation lists these separately for review instead of calling
them missing paid credits. The normal processor only selects open orders, so any
closed orders in the missing-credit report need a separately reviewed recovery.
Before resuming, review the full normal 21-day lookback for older orders paid
late. Applying a manual recovery also requires recording its source order in the
success ledger, after confirmation, to avoid a later duplicate.

To recover an approved missing-credit list through the same credit handler:

```sh
# Read-only preflight of the specific reviewed list.
node recover_subscription_credits.js --review-dir data/subscription_review_2026-12-01_to_22

# Apply that list after it has been approved.
node recover_subscription_credits.js --review-dir data/subscription_review_2026-12-01_to_22 --apply
```

Recovery requires the pause marker and uses the same processing lock. It checks
the original review's count and total, backs up the success/failure ledgers and
any attempt journal, and restricts processing to the approved order IDs. Every
order must still be paid, with the same customer and credit amount. Unpaid and
authorized-only orders are never credited by recovery. The API history and local
ledgers are checked again immediately before each credit. A successful POST must
also have exactly one matching order-tagged transaction in the live history
before the success ledger is appended. Confirmed transaction IDs are recorded in
the attempt journal, `output.log`, and recovery `results.csv`/`results.jsonl`.

Each recovery writes its own summary, preflight, approved-list copy, ledger
backups, and result files under `data/subscription_recovery_<timestamp>/` (or
`--output-dir DIR`). An uncertain result stops the batch and remains blocked for
reconciliation. A later run uses a new output directory and skips verified
credits already in the success ledger. Historical failure-ledger entries remain
as history; their subsequent successes appear in the success ledger and recovery
logs. Recovery leaves scheduled processing paused. Rerun the read-only
reconciliation afterward to verify the batch before resuming the normal job.

Subscription failure alerts
---------------------------
Scheduled subscription runs use `run.sh`, which emails **jdeck88@gmail.com** if
Node cannot start, the processor exits unsuccessfully, the run exceeds 30 minutes,
or the subsequent Git sync fails. Processing failures exit before Git operations.
Intentional pauses exit quietly without running the processor or Git. The wrapper
handles the alert so the processor does not send a duplicate error email.
Repository sync stages updates to tracked `data/order_data_*.csv` ledgers only.
Private attempt journals and other ignored exports remain local and cannot break
the staging step.

`subscription_failure_alert.py` uses Python's standard library and the existing
`MAIL_USER`/`MAIL_ACCESS` SMTP credentials in `localline/.env`, so a missing Node
dependency cannot disable the alert sender. Alerts are persisted before delivery,
tried three times, and left in `data/subscription_failure_alerts/` if sending fails.
The next scheduled subscription run retries that outbox, including while credit
processing is paused. Accepted messages are recorded with message IDs in
`data/subscription_failure_alerts.jsonl`. SMTP credentials and raw run logs are
never included in alert messages.

```sh
# Clearly labeled live test email; does not run subscription processing.
/usr/bin/python3 subscription_failure_alert.py --test

# Tests with mocked SMTP and isolated cron-wrapper fixtures.
/usr/bin/python3 -m unittest discover -s . -p subscription_failure_alert_test.py
```

These alerts depend on cron and the host being available. An outage that prevents
the scheduled wrapper itself from running requires an external uptime monitor.

Environment
These scripts rely on a `.env` file (not committed). Typical fields:
```
USERNAME=user_email
PASSWORD=user_pass

MAIL_ACCESS=mail_access_key
MAIL_USER=mail_access_email

ENVIRONMENT=PRODUCTION | DEVELOPMENT
```

Delivery order slips
--------------------
`delivery_orders.js` exports one US Letter page per order. The delivery report
email and the run log identify orders that exceed one page. The PDF attachment
contains the orders that fit.

The slips use `images/full-farm-csa-blog-qr.png` to link to the Deck Family
Farm blog by default. Set `FULL_FARM_NEWSLETTER_URL` in `localline/.env` to
use a different public signup URL. Set
`FULL_FARM_NEWSLETTER_SHORT_URL` to a short public URL leading to the same
signup for readers of the printed slips. Set `FULL_FARM_NEWSLETTER_URL=` to
switch the QR code and yellow signup label to a prefilled email.

The **Next pickup** reminder reads Local Line's published pickup dates and
cutoffs for the order's fulfillment strategy ID. For CSVs without that ID, it
looks up the Local Line order by number. The member's price-list ordering
hours can move a pickup cutoff earlier.

Full Farm's regular Friday and Saturday pickup cycles close Wednesday at
11:59 p.m. Pacific. Tuesday cycles close Sunday at 11:59 p.m. Pacific.

The holiday notice in `localline/delivery_holidays.json` prints for orders
scheduled for December 15–24, 2026. The slip uses `closedFulfillmentDates`
to skip December 22, 25, and 26 in next-pickup reminders. Restart dates and
deadlines come from published Local Line pickup options. Change checkout
availability in Local Line.

- To view or change a site, go to **Local Line Back Office → Fulfillment →
  Pick up locations → Edit → Pick up availability**. Set the custom dates or
  recurring schedule, **Days before**, **Cutoff time**, and **Days in the
  future** there. Use the location's visibility and price list settings to
  control where it is offered.
- To view or change store hours, go to **Price lists → Settings for the
  member's price list → Open/Close**. The slip prints Pacific time.
- The first confirmed reminder is saved under
  `localline/data/delivery_pickup_reminders/<current-pickup-date>/`. After
  its cutoff passes, a reprint uses the saved reminder because Local Line
  removes expired dates from its available options. Reprints of past
  pickups without a saved reminder leave this section blank.

Scripts overview
- `run.sh`: loads NVM and runs a named script (cron entrypoint)
- `utilities.js`: Local Line API + email helpers (library, not a cron target)
- `checklists.js`: dropsite manifests + frozen/dairy packlists (PDF, emailed)
- `delivery_orders.js`: delivery order PDFs (grouped Frozen/Dairy/Tote) and labels
- `vendors.js`: vendor pull lists for a fulfillment date
- `optimaroute.js`: optimaroute.xlsx with per-customer Frozen/Dairy/Tote counts
- `subscriptions.js`: subscription payment report + account updates
- `weekly_kpi.js`: weekly KPI report
- `weekly_benefits.js`: weekly benefits report
- `dufb_summary_sales_report.js`: monthly DUFB summary report
- `monthly_customers.js`: monthly customer report
- `monthly_vendors.js`: monthly vendor summary report
- `dairy_monitor.js`: flags members with `CSA Only` customer-account tags who ordered from the target dairy vendor (currently `radiant` / Vendor ID `3158`), emails a detailed body summary, and attaches a PDF report
- `product_kpi.js`: product KPI export over a date range
- `new_subscribers.js`: report of new subscribers
- `status_change.js`: compares subscriber exports by plan number and includes CSA Store signups submitted during the Pacific report week. It lists the Local Line plan when the same email appears in both sources. The report reads signups using the sibling `csa-store` checkout's database settings and installed dependencies. Set `CSA_STORE_ROOT` in `localline/.env` if that checkout is elsewhere.
- `pricelist_checker.js`: checks price list consistency
- `fulfillment_strategies.js`: exports active fulfillment strategies/dropsites with schedules
- `download_subscriber_meta_report.sh`: downloads subscriber meta report used by subscriber scripts
- `auto_sub_index.js`: Express API that creates subscription orders
- `auto_sub_constants.js`, `auto_sub_request.js`: helpers for `auto_sub_index.js`
- `testEmail.js`: quick SMTP/email config test

Crontab Scripts
```
# **************************************** #
# Ffcsa/localline Scripts
# **************************************** #
# DAILY
# 6:01 AM PT daily — subscriptions.js
1 13 * * * /home/exouser/code/ffcsa_scripts/localline/run.sh subscriptions.js
# 12:01 PM PT daily — subscriptions.js
1 19 * * * /home/exouser/code/ffcsa_scripts/localline/run.sh subscriptions.js
# 6:01 PM PT daily — subscriptions.js
1 1 * * * /home/exouser/code/ffcsa_scripts/localline/run.sh subscriptions.js
# 12:01 AM PT daily — subscriptions.js
1 7 * * * /home/exouser/code/ffcsa_scripts/localline/run.sh subscriptions.js
# 3:02 AM PT daily — download_subscriber_meta_report.sh
2 10 * * * /home/exouser/code/ffcsa_scripts/localline/download_subscriber_meta_report.sh
# 4:20 AM PT daily — pricelist_checker.js
20 11 * * * /home/exouser/code/ffcsa_scripts/localline/run.sh pricelist_checker.js

# WEEKLY - MONDAY
# 3:00 AM PT every Monday — delivery_orders.js
0 10 * * 1 /home/exouser/code/ffcsa_scripts/localline/run.sh delivery_orders.js
# 3:04 AM PT every Monday — checklists.js
4 10 * * 1 /home/exouser/code/ffcsa_scripts/localline/run.sh checklists.js
# 4:11 AM PT every Monday — vendors.js
11 11 * * 1 /home/exouser/code/ffcsa_scripts/localline/run.sh vendors.js
# 4:12 AM PT every Monday — weekly_kpi.js
12 11 * * 1 /home/exouser/code/ffcsa_scripts/localline/run.sh weekly_kpi.js
# 4:13 AM PT every Monday — weekly_benefits.js
13 11 * * 1 /home/exouser/code/ffcsa_scripts/localline/run.sh weekly_benefits.js
# 4:15 AM PT every Monday — optimaroute.js
15 11 * * 1 /home/exouser/code/ffcsa_scripts/localline/run.sh optimaroute.js

# WEEKLY - TUESDAY
# 4:05 AM PT every Tuesday — status_change.js
5 11 * * 2 /home/exouser/code/ffcsa_scripts/localline/run.sh status_change.js

# WEEKLY - THURSDAY
# 4:00 AM PT every Thursday — delivery_orders.js
0 11 * * 4 /home/exouser/code/ffcsa_scripts/localline/run.sh delivery_orders.js
# 4:04 AM PT every Thursday — checklists.js
4 11 * * 4 /home/exouser/code/ffcsa_scripts/localline/run.sh checklists.js
# 4:11 AM PT every Thursday — vendors.js
11 11 * * 4 /home/exouser/code/ffcsa_scripts/localline/run.sh vendors.js
# 4:15 AM PT every Thursday — optimaroute.js
15 11 * * 4 /home/exouser/code/ffcsa_scripts/localline/run.sh optimaroute.js

# WEEKLY - FRIDAY
# 4:15 AM PT every Friday — fulfillment_strategies.js
15 11 * * 5 /home/exouser/code/ffcsa_scripts/localline/run.sh fulfillment_strategies.js

# MONTHLY
# 5:00 AM PT on the 26th — dufb_summary_sales_report.js
0 12 26 * * /home/exouser/code/ffcsa_scripts/localline/run.sh dufb_summary_sales_report.js
# 3:01 AM PT on the 1st — monthly_customers.js
1 10 1 * * /home/exouser/code/ffcsa_scripts/localline/run.sh monthly_customers.js
# 3:03 AM PT on the 1st — monthly_vendors.js
3 10 1 * * /home/exouser/code/ffcsa_scripts/localline/run.sh monthly_vendors.js
```
