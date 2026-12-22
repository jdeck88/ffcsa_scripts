// Using the following get  the "access" property
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const fastcsv = require('fast-csv');
const PDFDocument = require('pdfkit-table');
const axios = require('axios');
const utilities = require('./utilities');
const { DateTime } = require('luxon');  // At top of file, if not already
const { readLedger, writeEntryToCSV, processCreditEntries } = require('./subscription_credits');


function readExistingEntries(filePath) {
  return [...readLedger(filePath, { allowMissing: true }).keys()];
}

async function run(filename, customerData, orderDayFormatted, lastWeekFormatted, accessToken, options = {}) {
  return new Promise((resolve, reject) => {
    const environment = options.environment ?? process.env.ENVIRONMENT;
    const dataDir = options.dataDir || path.join(__dirname, 'data');
    const pdf_file = path.join(dataDir, `subscriptions_${orderDayFormatted}.pdf`);
    const order_data_success_file = path.join(dataDir, `order_data_${environment}_success.csv`);
    const order_data_fail_file = path.join(dataDir, `order_data_${environment}_fail.csv`);

    const doc = new PDFDocument();

    doc.on('finish', () => {
      console.log('PDF created successfully.');
    });

    doc.on('error', (error) => {
      console.error('PDF creation error:', error);
      reject(error);
    });

    const output = fs.createWriteStream(pdf_file);
    output.on('error', reject);
    doc.pipe(output);
    const subscribers = [];
    const subscribers_issues = [];

    const input = fs.createReadStream(filename);
    const parser = fastcsv.parse({ headers: true });
    input.on('error', error => parser.destroy(error));
    input.pipe(parser)
      .on('data', (row) => {
        const productSubtotal = parseFloat(row['Product Subtotal']);

        // payment__status=PAID&payment__status=AUTHORIZED&' +
        if ([200.00, 300.00, 500.00, 86.00, 100.00, 150.00, 250.00, 120.00].includes(productSubtotal)) {
          if (row['Payment Status'] === "PAID" || row['Payment Status'] === "AUTHORIZED") {
            let statusString = row['Payment Status']
            let successString = 'PENDING';
            // JBD change 6/23/2025 -- IGNORE SNAP payments, we no longer are processing through
            // the subscription system
            if (row['Payment Method'] == 'SNAP') {
              successString = 'PENDING';
              statusString = 'SNAP';
            } else {
              subscribers.push({
                Success: successString,
                Status: statusString,
                Date: row['Date'],
                Customer: row['Customer'],
                email: row['Email'],
                'Product': row['Product'],
                'Product Subtotal': row['Product Subtotal'],
                'Order': row['Order']
              });
            }
          } else {
            let statusString = row['Payment Status']
            let successString = 'FAIL';
            if (row['Payment Method'] == 'SNAP') {
              statusString = 'SNAP';
              successString = 'PENDING';
            } else {
              subscribers_issues.push({
                Success: successString,
                Status: statusString,
                Date: row['Date'],
                Customer: row['Customer'],
                email: row['Email'],
                'Product': row['Product'],
                'Product Subtotal': row['Product Subtotal'],
                'Order': row['Order']
              });
            }
          }
        }
      })
      .on('end', async () => {
        try {
        subscribers.sort((a, b) => a['Product'].localeCompare(b['Product']));
        subscribers_issues.sort((a, b) => a['Product'].localeCompare(b['Product']));

        // Combine the two arrays based on the "email" field and add "id" to the subscribers array
        const combinedData = subscribers.map(subscriber => {
          const customerIds = [...new Set(customerData.filter(cust =>
            String(cust.email).trim().toLowerCase() === String(subscriber.email).trim().toLowerCase()
          ).map(cust => cust.id))];
          if (customerIds.length !== 1) throw new Error(`Order ${subscriber.Order} has no unique customer match; processing stopped.`);
          return {
            success: subscriber.Success,
            status: subscriber.Status,
            id: customerIds[0],
            customer: subscriber.Customer,
            email: subscriber.email,
            subscription_date: subscriber.Date,
            level: subscriber['Product'],
            amount: subscriber['Product Subtotal'],
            order: subscriber['Order']
          };
        });

        // Combine the two arrays based on the "email" field and add "id" to the subscribers array
        const combinedDataIssues = subscribers_issues.map(subscriber => {
          const customer = customerData.find(cust => cust.email === subscriber.email);
          return {
            success: subscriber.Success,
            status: subscriber.Status,
            id: customer ? customer.id : '',
            customer: subscriber.Customer,
            email: subscriber.email,
            subscription_date: subscriber.Date,
            level: subscriber['Product'],
            amount: subscriber['Product Subtotal'],
            order: subscriber['Order']
          };
        });


        const orderDataFailFile = readExistingEntries(order_data_fail_file);
        let num_subscriptions = await processCreditEntries(combinedData, {
          environment,
          successFile: order_data_success_file,
          attemptsFile: path.join(dataDir, `order_data_${environment}_credit_attempts.jsonl`),
          accessToken,
          postCredit: options.postCredit,
        });
        for (const entry of combinedDataIssues) {                
          if (orderDataFailFile.includes(entry.order.toString())) {
            //if (orderDataFailFile.some(existingEntry => existingEntry.id === entry.id)) {
            console.log(`${entry.order} EXISTS FAIL FILE, DO NOTHING`)
          } else {
            console.log(`${entry.order} DOES NOT EXIST FAIL FILE, ADD...`)
            writeEntryToCSV(order_data_fail_file, entry);
            orderDataFailFile.push(String(entry.order));
          }
          num_subscriptions = num_subscriptions + 1
        }
        console.log(num_subscriptions + " subscriptions made, including ones with issues")


        let allCombinedData = combinedData.concat(combinedDataIssues);

        allCombinedData = allCombinedData.filter(entry => entry.success !== "ENTERED");

        // Filter the data for the first table (excluding SNAP)
        const nonSnapData = allCombinedData.filter(item => item.status !== 'SNAP');

        // Define the first table
        const nonSnapTable = {
          title: 'Subscriptions',
          headers: ['Credit Balance', 'Status', 'CustomerID', 'OrderID', 'Customer', 'Email', 'Subscription Date', 'Level', 'Total'],
          rows: nonSnapData.map(item => [item.success, item.status, item.id, item.order, item.customer, item.email, item.subscription_date, item.level, item.amount]),
        };

        try {
          doc.font('Times-Bold');
          doc.fontSize(14);  
          doc.text('Subscription Results from ' + lastWeekFormatted + " to " + orderDayFormatted, {
            align: 'center',  
          });

          doc.moveDown(1);

          doc.fontSize(12);  
          doc.font('Times-Roman');

          await doc.table(nonSnapTable);

        } catch (error) {
          console.error('Error creating table:', error);
          throw new Error(error);
        }

        // sort allbombined data on success field in reverse alphabetical order
        allCombinedData.sort((a, b) => String(b.success).localeCompare(String(a.success)));

        // Build summaryText
        /*
        let titleText = `<pre>FFCSA Subscribers Report\n`;
         const pacificTime = DateTime.now().setZone('America/Los_Angeles').toFormat('yyyy-MM-dd HH:mm');
        titleText += `Generated on ${pacificTime}\n`;

        const results = {
          count: num_subscriptions,
          pdf_file: pdf_file,
          body_text: formatTextTable({
            title: 'All Data in Text Format (see attached PDF for another view)',
            headers: ['Credit Balance', 'Status', 'CustomerID', 'OrderID', 'Customer', 'Email', 'Subscription Date', 'Level', 'Total'],
            rows: allCombinedData.map(item => [ item.success, item.status, item.id, item.order, item.customer, item.email, item.subscription_date, item.level, item.amount, ]),
          })
        };
        */
        // Build titleText with <pre> block
        let bodyText = `FFCSA Subscribers Report\n`;
        const pacificTime = DateTime.now().setZone('America/Los_Angeles').toFormat('yyyy-MM-dd HH:mm');
        bodyText += `Generated on ${pacificTime}\n`;

        // Create body text table
        bodyText += formatTextTable({
          headers: ['Credit Balance', 'Status', 'CustomerID', 'OrderID', 'Customer', 'Email', 'Subscription Date', 'Level', 'Total'],
          rows: allCombinedData.map(item => [
            item.success,
            item.status,
            item.id,
            item.order,
            item.customer,
            item.email,
            item.subscription_date,
            item.level,
            item.amount,
          ]),
        });

        const results = {
          count: num_subscriptions,
          pdf_file: pdf_file,
          body_text: `<pre>${bodyText}</pre>`
        };

        output.once('finish', () => {
          console.log("Success!")
          resolve(results);
        });
        doc.end();


        } catch (error) {
          doc.end();
          reject(error);
        }
      })
      .on('error', (error) => {
        doc.end();
        reject(error);
      });
  });
}


async function populateCustomers(accessToken) {
  // NOTE, i reported a bug in paging responses where certain results returned duplicate customers
  // for now i set page_size to 1000 to work around
  let apiUrl = 'https://localline.ca/api/backoffice/v2/customers/?page=1&page_size=1000'; // Initial API URL

  let allCustomers = []; // Array to store customer data

  while (apiUrl) {
    try {
      const headers = {
        'Authorization': `Bearer ${accessToken}`
      };

      const response = await axios.get(apiUrl, {
        headers: headers
      });

      const { results, next } = response.data;

      // Extract and push "id" and "email" of each customer to the array
      results.forEach(customer => {
        allCustomers.push({ id: customer.id, email: customer.email });
      });

      // Check if there is a next page
      apiUrl = next ? next : null;
    } catch (error) {
      console.error('Error fetching data:', error);
      throw new Error(error)
    }
  }

  // Now, allCustomers array contains the "id" and "email" of all customers
  return allCustomers; // Return the array when done

}

async function subscriptions(yesterday,lastweek) {
  try {
    console.log(`Subscriptions called with startDate: ${lastweek}, endDate: ${yesterday}`);

    const url = 'https://localline.ca/api/backoffice/v2/orders/export/?' +
      'file_type=orders_list_view&' +
      'send_to_email=false&destination_email=fullfarmcsa%40deckfamilyfarm.com&direct=true&' +
      `start_date=${lastweek}&` +
      `end_date=${yesterday}&` +
      'price_lists=2719&status=OPEN'

    // Login
    const data = await utilities.getAccessToken();
    const accessToken = JSON.parse(data).access;
    if (!accessToken) throw new Error('Subscription login failed');
    console.log('fetching customers ...');
    const customerData = await populateCustomers(accessToken);
    const exportData = await utilities.getRequestID(url, accessToken);
    const id = JSON.parse(exportData).id;
    const subscription_result_url = await utilities.pollStatus(id, accessToken);
    if (!subscription_result_url) throw new Error('Subscription export did not complete');
    const filename = await utilities.downloadData(subscription_result_url, `subscriptions_${yesterday}.csv`);
    const results = await run(filename, customerData, yesterday, lastweek, accessToken);
    const emailOptions = {
      to: 'jdeck88@gmail.com',
      cc: 'fullfarmcsa@deckfamilyfarm.com',
      subject: `Subscriptions made on ... ${lastweek} to ${yesterday}`,
      html: results.count > 0 ? results.body_text : '<pre>No new subscribers this day. No file to attach</pre>',
    };
    if (results.count > 0) {
      emailOptions.attachments = [{ filename: `subscriptions_${yesterday}.pdf`, content: fs.readFileSync(results.pdf_file) }];
    }
    await utilities.sendEmail(emailOptions);
  } catch (error) {
    process.exitCode = 1;
    console.error('An error occurred:', error);
    if (process.env.FFCSA_FAILURE_ALERT_HANDLED_BY_WRAPPER !== '1') {
      await utilities.sendErrorEmail(error);
    }
  }
}

function formatTextTable({ title, headers, rows }) {
  const colWidths = headers.map((header, i) => {
    const maxDataLength = Math.max(...rows.map(row => String(row[i] ?? '').length));
    return Math.max(header.length, maxDataLength) + 2;
  });

  const formatRow = (row) =>
    row.map((cell, i) => String(cell ?? '').padEnd(colWidths[i])).join('');

  let output = '\n\n';
  output += formatRow(headers) + '\n';
  output += colWidths.map(w => '-'.repeat(w)).join('') + '\n';
  for (const row of rows) {
    output += formatRow(row) + '\n';
  }

  return output;
}


// Run the delivery_order script
//orderDayFormatted = '2023-10-31'

//subscriptions('2024-03-01','2024-02-26');
//subscriptions('2024-11-03','2024-11-01');
//subscriptions(utilities.getOrderDay(),utilities.getOrderDayMinusTwentyOne());


// Main logic for handling command-line arguments or default calls
if (require.main === module) {
  if (fs.existsSync(path.join(__dirname, 'data', 'subscriptions.paused'))) {
    console.error('Subscription processing is paused for credit reconciliation.');
    process.exit(2);
  }
  const lock = path.join(__dirname, 'data', 'subscriptions.lock');
  try { fs.mkdirSync(lock); }
  catch (error) {
    console.error(`Cannot acquire subscription processing lock (${error.code}); check for an active or interrupted run.`);
    process.exit(2);
  }
  const now = DateTime.now().setZone('America/Los_Angeles');
  const start = process.argv[2] === 'today' ? now.minus({ days: 1 }).toISODate() : utilities.getOrderDayMinusTwentyOne();
  subscriptions(now.toISODate(), start)
    .catch(error => { console.error(error.message); process.exitCode = 1; })
    .finally(() => fs.rmdirSync(lock));
}

module.exports = { run, subscriptions };
