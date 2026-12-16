const fs = require('fs');
const path = require('path');
const { pipeline } = require('node:stream/promises');
require('dotenv').config();
const PDFDocument = require('pdfkit-table');
const fastcsv = require('fast-csv');
const QRCode = require('qrcode');
const utilities = require('./utilities');
const boxContents = require('./box_contents');
const { loadPickupReminders, pickupDayKey } = require('./delivery_pickup_reminders');
const { notice: holidayNotice } = require('./delivery_holidays.json');

function attachPdfWriteHandlers(doc, pdfFile, resolve, reject, successMessage) {
  const writeStream = fs.createWriteStream(pdfFile);
  let settled = false;

  const resolveOnce = () => {
    if (settled) return;
    settled = true;
    if (successMessage) {
      console.log(successMessage);
    }
    resolve(pdfFile);
  };

  const rejectOnce = (error) => {
    if (settled) return;
    settled = true;
    console.error('PDF creation error:', error);
    reject(error);
  };

  writeStream.on('finish', resolveOnce);
  writeStream.on('error', rejectOnce);
  doc.on('error', rejectOnce);
  doc.pipe(writeStream);

  return writeStream;
}

// Shared manual dispositions map (from manual_dispositions.json)
let MANUAL_DISPOSITIONS = {};
let MANUAL_DISPOSITIONS_LOWER = new Map();
const manualDispositionsPath = path.join(__dirname, 'manual_dispositions.json');
try {
  if (fs.existsSync(manualDispositionsPath)) {
    MANUAL_DISPOSITIONS = JSON.parse(
      fs.readFileSync(manualDispositionsPath, 'utf8')
    );
    MANUAL_DISPOSITIONS_LOWER = buildLowercaseMap(MANUAL_DISPOSITIONS);
  }
} catch (err) {
  console.error('[delivery_orders] Error reading manual_dispositions.json:', err);
}

function buildLowercaseMap(manualDispositions) {
  const map = new Map();
  for (const [key, value] of Object.entries(manualDispositions || {})) {
    const normalizedKey = String(key || '').trim().toLowerCase();
    if (normalizedKey) {
      map.set(normalizedKey, value);
    }
  }
  return map;
}

function findManualDisposition(productId, productName, manualDispositions, manualDispositionsLower) {
  const productIdNormalized = String(productId || '').trim().toLowerCase();
  const productNameNormalized = String(productName || '').trim().toLowerCase();

  let manualRaw = manualDispositions[productId];
  if (!manualRaw && productName) {
    manualRaw = manualDispositions[productName];
  }
  if (!manualRaw && manualDispositionsLower) {
    for (const [key, value] of manualDispositionsLower.entries()) {
      if (
        (productIdNormalized && productIdNormalized.includes(key)) ||
        (productNameNormalized && productNameNormalized.includes(key))
      ) {
        manualRaw = value;
        break;
      }
    }
  }

  return manualRaw;
}

function computeDispositionForRow(row, manualDispositions, manualDispositionsLower) {
  const productId = String(row['Product ID'] || '').trim();
  const productName = String(row['Product'] || '').trim();
  const manualRaw = findManualDisposition(
    productId,
    productName,
    manualDispositions,
    manualDispositionsLower
  );

  const manualLower = (manualRaw || '').toLowerCase();
  if (manualLower === 'dairy' || manualLower === 'frozen' || manualLower === 'tote') {
    return manualLower;
  }

  const tag = (row['Packing Tag'] || '').trim().toLowerCase();
  if (tag === 'dairy') return 'dairy';
  if (tag === 'frozen') return 'frozen';
  return 'tote';
}

function getBoxContentName(category) {
  const prefix = 'Box Contents - ';
  const text = String(category || '').trim();
  return text.startsWith(prefix) ? text.slice(prefix.length).trim() : '';
}

function normalizeDropSiteKey(dropSite) {
  return String(dropSite || '').trim().toLowerCase();
}

function normalizeDropSiteColors(colors) {
  const normalizedColors = {};

  for (const [key, value] of Object.entries(colors || {})) {
    const normalizedKey = normalizeDropSiteKey(key);
    if (normalizedKey) {
      normalizedColors[normalizedKey] = value;
    }
  }

  return normalizedColors;
}

// Load or initialize drop site colors
function loadDropSiteColors(filePath) {
  if (fs.existsSync(filePath)) {
    return normalizeDropSiteColors(
      JSON.parse(fs.readFileSync(filePath, 'utf8'))
    );
  }
  return {};
}

// Save updated drop site colors
function saveDropSiteColors(filePath, colors) {
  fs.writeFileSync(
    filePath,
    JSON.stringify(normalizeDropSiteColors(colors), null, 2),
    'utf8'
  );
}

// Generate random pastel color
function generateRandomPastelColor() {
  const r = Math.floor((Math.random() * 127) + 127);
  const g = Math.floor((Math.random() * 127) + 127);
  const b = Math.floor((Math.random() * 127) + 127);
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}

async function writeLabelPDF(csvFilePath) {
  return new Promise((resolve, reject) => {
    console.log("Starting writeLabelPDF...");

    const labelSet = new Map();
    const dropSiteColorsPath = path.join(__dirname, 'drop_site_colors.json');
    let dropSiteColors = {};

    // 1️⃣ Load existing drop site colors
    try {
      dropSiteColors = loadDropSiteColors(dropSiteColorsPath);
    } catch (err) {
      console.error("Error reading drop_site_colors.json:", err);
      dropSiteColors = {};
    }

    // 2️⃣ Read CSV and group labels
    fs.createReadStream(csvFilePath)
      .pipe(fastcsv.parse({ headers: true }))
      .on('data', (row) => {
        const firstName = row['First Name']?.trim();
        const lastName = row['Last Name']?.trim();
        const dropSiteRaw = row['Fulfillment Name']?.trim();

        if (firstName && lastName && dropSiteRaw && dropSiteRaw !== 'Membership Purchase - Fulfilled Electronically every 30 days!') {
          const normalizedDropSite = dropSiteRaw.toLowerCase();

          // Unique key per customer + drop site
          const key = `${firstName.toLowerCase()}|${lastName.toLowerCase()}|${normalizedDropSite}`;

          if (!labelSet.has(key)) {
            labelSet.set(key, {
              firstName,
              lastName,
              dropSite: normalizedDropSite
            });

            // Assign color if needed
            if (!dropSiteColors[normalizedDropSite]) {
              dropSiteColors[normalizedDropSite] = generateRandomPastelColor();
            }
          }
        }
      })
      .on('end', () => {
        const labels = Array.from(labelSet.values());
        console.log(`Parsed ${labels.length} unique labels`);

        // 3️⃣ Sort by Last Name, First Name
        labels.sort((a, b) => {
          const dropSiteCompare = a.dropSite.localeCompare(b.dropSite);
          if (dropSiteCompare !== 0) return dropSiteCompare;

          const lastNameCompare = a.lastName.localeCompare(b.lastName);
          if (lastNameCompare !== 0) return lastNameCompare;

          return a.firstName.localeCompare(b.firstName);
        });


        // 4️⃣ Generate PDF
        console.log("generating PDF")
        const doc = new PDFDocument({ margin: 0 });
        const outputPath = path.join('data', 'labels.pdf');
        const writeStream = fs.createWriteStream(outputPath);

        doc.pipe(writeStream);

        const labelWidth = 180;
        const labelHeight = 72;
        const marginLeft = 18;
        const marginTop = 36;
        const horizontalGap = 12;

        labels.forEach((label, index) => {
          // Temporary don't print label for home delivery.
          // We need to pass these into optimaroute first
          //if (label.dropSite === 'home delivery - eugene/springfield/junction city') {
          // return;  // 🚫 Skip this label
          //}
          const row = Math.floor(index / 3) % 10;
          const col = index % 3;

          const x = marginLeft + col * (labelWidth + horizontalGap);
          const y = marginTop + row * labelHeight;

          if (index > 0 && index % 30 === 0) doc.addPage();

          const footerHeight = labelHeight * 0.5;  // Bottom half for Drop Site

          //console.log(`${label.lastName}, ${label.firstName}`)
          // 1️⃣ Print Customer Name (Top Half)
          doc.font('Helvetica-Bold')
            .fillColor('black')
            .fontSize(12)
            .text(`${label.lastName}, ${label.firstName}`, x, y + 15, {
              width: labelWidth,
              align: 'center'
            });

          // 2️⃣ Draw background for Drop Site (Bottom Half)
          doc.fillColor(dropSiteColors[label.dropSite])
            .rect(x, y + footerHeight, labelWidth, footerHeight)
            .fill();

          // 3️⃣ Print Drop Site name over pastel
          dropsiteColor = 'black'
          // lcfm defaults to dark color so make text white just for this one
          if (label.dropSite.trim().toLowerCase() === 'lcfm') {
            dropsiteColor = 'white';
          }
          doc.fillColor(dropsiteColor)
            .font('Helvetica-Bold')
            .fontSize(10)
            .text(label.dropSite, x, y + footerHeight + (footerHeight / 2) - 5, {
              width: labelWidth,
              align: 'center'
            });
        });


        writeStream.on('finish', () => {
          console.log("Labels PDF generated:", outputPath);

          saveDropSiteColors(dropSiteColorsPath, dropSiteColors);
          console.log("drop_site_colors.json updated.");

          resolve(outputPath);
        });

        writeStream.on('error', (err) => {
          console.error("PDF generation error:", err);
          reject(err);
        });

        // Now finalize PDF
        console.log("Ending PDF generation...");
        doc.end();

      });
  });
}

// Function to read CSV and return a promise with the ordered vendor list
// Function to read a list of vendors from a file and return a promise with the ordered vendor list
function readVendorOrder(filePath) {
  return new Promise((resolve, reject) => {
    const vendorOrder = [];

    fs.createReadStream(filePath)
      .pipe(fastcsv.parse({ headers: true }))
      .on('data', (row) => {
        if (row.vendor) {
          vendorOrder.push(row);
        }
      })
      .on('end', () => {
        //console.log('Vendor order loaded:', vendorOrder);
        resolve(vendorOrder);
      })
      .on('error', (err) => {
        reject(err);
      });
  });
}

function sortItemsByLocationVendorAndProduct(items, vendorOrder, vendorLocations = {}) {
  // Create a map for quick lookup of vendor order
  const vendorOrderMap = {};
  vendorOrder.forEach((vendorObj, index) => {
    vendorOrderMap[vendorObj.vendor] = index;
  });

  const defaultOrderValue = vendorOrder.length;

  // Sort items based on location (if available), vendor order, and product name
  return items.sort((a, b) => {
    // Get the location for each vendor, default to empty string if not available
    const locationA = vendorLocations[a.vendor] || '';
    const locationB = vendorLocations[b.vendor] || '';

    // Sort by location first if vendorLocations is provided
    if (Object.keys(vendorLocations).length > 0) {
      if (locationA < locationB) {
        return -1; // a should come before b
      } else if (locationA > locationB) {
        return 1; // a should come after b
      }
    }

    // If locations are the same or if vendorLocations is not provided, sort by vendor order
    const vendorOrderA = vendorOrderMap.hasOwnProperty(a.vendor) ? vendorOrderMap[a.vendor] : defaultOrderValue;
    const vendorOrderB = vendorOrderMap.hasOwnProperty(b.vendor) ? vendorOrderMap[b.vendor] : defaultOrderValue;

    if (vendorOrderA < vendorOrderB) {
      return -1; // a should come before b
    } else if (vendorOrderA > vendorOrderB) {
      return 1; // a should come after b
    }

    // If vendors are the same, sort by product name
    if (a.product < b.product) {
      return -1; // a should come before b
    } else if (a.product > b.product) {
      return 1; // a should come after b
    }

    return 0; // a and b are equal in terms of location, vendor, and product
  });
}

async function writeCustomerNotePDF(filename, fullfillmentDateEnd) {
  const vendorOrder = await readVendorOrder('vendor_order.csv');
  return new Promise((resolve, reject) => {
    const pdf_file = 'data/customer_notes.pdf';

    // Create a new PDF document
    const doc = new PDFDocument({ bufferPages: true });
    attachPdfWriteHandlers(
      doc,
      pdf_file,
      resolve,
      reject,
      'PDF with customer notes created successfully.'
    );
    const pageNumbering = new Map();

    const currentPageIndex = () => {
      const range = doc.bufferedPageRange();
      return range.start + range.count - 1;
    };

    // Initialize variables to group items by "Customer Name"
    const customers = {}; // Store customer data including attributes
    let currentCustomerName = null;

    const sortedData = [];

    // Read the CSV file and sort by "Customer Name" before processing
    fs.createReadStream(filename)
      .pipe(fastcsv.parse({ headers: true }))
      .on('data', (row) => {
        sortedData.push(row);
      })
      .on('end', () => {
        // Sort the data by "Customer Name"
        //sortedData.sort((a, b) => a['Customer'].localeCompare(b['Customer']));
        sortedData.sort((a, b) => { return a['Last Name'].localeCompare(b['Last Name']); });


        // Process the sorted data
        sortedData.forEach((row) => {
          //const customerName = row['Customer'];
          const customerName = `${row['Last Name']}, ${row['First Name']}`;
          const customerNote = row['Customer Note'];
          const priceList = row['Price List'];

          // Only include customers with non-blank customer notes
          if (customerNote && customerNote.trim() !== '') {
            if (customerName !== currentCustomerName) {
              currentCustomerName = customerName;
              customers[customerName] = {
                customerNote: customerNote,
                priceList: priceList
              };
            }
          }
        });

        // Add the fulfillment date at the top, only once
        doc.font('Helvetica-Bold')
          .fontSize(16)
          .text(`Customer Notes for Fulfillment Date: ${fullfillmentDateEnd}`, { align: 'center', underline: true });
        doc.moveDown(1.5);

        // Iterate through customers and generate the PDF content
        for (const customerName in customers) {
          const customerData = customers[customerName];

          if (customerData.customerNote) {
            // Customer Name
            doc.font('Helvetica-Bold')
              .fontSize(14)
              .text(`Customer Name: ${customerName}`, { underline: true });
            doc.moveDown(0.5);

            // Customer Notes
            doc.font('Helvetica')
              .fontSize(12)
              .text(`Customer Notes: ${customerData.customerNote}`);
            doc.moveDown(1.5);

            doc.font('Helvetica')
              .fontSize(12)
              .text(`Note taken on pricelist =  ${customerData.priceList}`);
            doc.moveDown(1.5);

            // Add a line after each customer
            doc.moveTo(doc.page.margins.left, doc.y)
              .lineTo(doc.page.width - doc.page.margins.right, doc.y)
              .stroke();
            doc.moveDown(0.5);
          }
        }

        doc.end();
      });
  });
}




async function writeSetupPDF(filename, fullfillmentDateEnd) {
  const vendorOrder = await readVendorOrder('vendor_order.csv');
  return new Promise((resolve, reject) => {
    const pdf_file = 'data/setup.pdf'
    const UNMAPPED_LOCATION = 'Unmapped';

    // Create a new PDF document
    // Create a new PDF document with custom margins
    const doc = new PDFDocument({
      margin: 30 
    });
    attachPdfWriteHandlers(doc, pdf_file, resolve, reject, `PDF created successfully.\n${pdf_file}`);
    const vendors = {}; // Store customer data including attributes
    let currentVendor = null;
    const sortedData = [];

    // Read the CSV file and sort by "Customer Name" before processing
    fs.createReadStream(filename)
      .pipe(fastcsv.parse({ headers: true }))
      .on('data', (row) => {
        sortedData.push(row);
      })
      .on('end', () => {
        sortedData.sort((a, b) => a['Vendor'].localeCompare(b['Vendor']));
        sortedData.forEach((row) => {
          const product = row['Product'] + ' - ' + row['Package Name'];
          quantity = Math.round(parseFloat(row['Quantity']));
          const numItems = Math.round(parseFloat(row['# of Items']));
          const itemUnit = row['Item Unit']
          const vendor = row['Vendor']
          const category = row['Category']
          // account for two different methods of counting items
          if (numItems > 1 && quantity == 1) {
            quantity = numItems
          }
          if (vendor !== currentVendor) {
            currentVendor = vendor;
            vendors[vendor] = {
              products: [],
              //		quantity: quantity,
              //		category: category,
              //		vendor: vendor
            };
          }
          if (category !== 'Membership') {
            vendors[vendor].products.push({ product, quantity, category, vendor });
          }
        });


        const aggregatedData = {};
        const vendorLocations = {};

        // Create a map for vendor locations
        vendorOrder.forEach(entry => {
          vendorLocations[entry.vendor] = entry.location;
        });

        // this is a map accourding to vendorOrder
        const vendorOrderMap = {};
        vendorOrder.forEach((vendorObj, index) => {
          vendorOrderMap[vendorObj.vendor] = index;
        });


        // Aggregate data by vendor and product
        for (const vendor in vendors) {
          const data = vendors[vendor];
          if (!aggregatedData[vendor]) {
            aggregatedData[vendor] = {};
          }
          data.products.forEach(product => {
            const productName = product.product;
            const category = product.category;
            const quantity = product.quantity;
            if (!aggregatedData[vendor][productName]) {
              aggregatedData[vendor][productName] = { category, total_quantity: 0 };
            }
            aggregatedData[vendor][productName].total_quantity += quantity;
          });
        }

        // Group vendors by location and sort products within each vendor
        const sortedDataByLocation = {};

        // Initialize the buckets for each location
        Object.values(vendorLocations).forEach(location => {
          if (location && !sortedDataByLocation[location]) {
            sortedDataByLocation[location] = {};
          }
        });
        sortedDataByLocation[UNMAPPED_LOCATION] = {};

        // Populate the buckets with vendors and their sorted products
        for (const vendor in aggregatedData) {
          const location = vendorLocations[vendor] || UNMAPPED_LOCATION;
          sortedDataByLocation[location] ||= {};

          // Sort the products within each vendor
          const sortedProducts = {};
          Object.keys(aggregatedData[vendor]).sort().forEach(productName => {
            sortedProducts[productName] = aggregatedData[vendor][productName];
          });

          sortedDataByLocation[location][vendor] = sortedProducts;
        }
        doc.fontSize(18).font('Helvetica-Bold').text('Setup Instructions for ' + fullfillmentDateEnd + ' Packout', { align: 'center', underline: true });
        doc.moveDown(0.5);

        for (const location in sortedDataByLocation) {
          const vendors = Object.keys(sortedDataByLocation[location]);
          if (vendors.length === 0) {
            continue;
          }

          // Print the location name
          // Draw the line across the page
          doc.moveTo(doc.page.margins.left, doc.y)
            .lineTo(doc.page.width - doc.page.margins.right, doc.y)
            .stroke();
          doc.moveDown(0.20);

          doc.fontSize(14).font('Helvetica-Bold').fillColor('#000000').text(location, { align: 'center' });

          // Draw the line across the page
          doc.moveTo(doc.page.margins.left, doc.y)
            .lineTo(doc.page.width - doc.page.margins.right, doc.y)
            .stroke();
          doc.moveDown(0.35);

          // Sort vendors based on vendor order
          vendors.sort((a, b) => {
            const orderA = vendorOrderMap.hasOwnProperty(a) ? vendorOrderMap[a] : vendorOrder.length;
            const orderB = vendorOrderMap.hasOwnProperty(b) ? vendorOrderMap[b] : vendorOrder.length;
            return orderA - orderB;
          });

          // Loop through each vendor within the current location
          for (const vendor of vendors) {
            // Print the vendor name
            doc.fontSize(12).font('Helvetica-Bold').fillColor('#000000').text(vendor);
            doc.moveDown(0.2);

            const products = sortedDataByLocation[location][vendor];
            const productNames = Object.keys(products);
            const productQuantities = productNames.map(productName => products[productName].total_quantity);
            const productCategories = productNames.map(productName => products[productName].category);

            // Print the table rows without headers using a thinner font
            for (let i = 0; i < productNames.length; i++) {
              const formattedQuantity = `${productQuantities[i]}`.padStart(3, ' ');
              doc.fontSize(12).font('Helvetica').fillColor('#333333').text(formattedQuantity, { continued: true }).text('  ', { continued: true }).text(`${productNames[i]}`);
            }
            doc.moveDown(0.35);
          }
          doc.moveDown(0.35); // Add extra space after each location
        }


        doc.end();
      })
  });
}

const farmEmail = 'fullfarmcsa@deckfamilyfarm.com';
const newsletterMailto = `mailto:${farmEmail}?subject=Full%20Farm%20CSA%20newsletter%20signup`;
const newsletterBlogUrl = 'https://www.deckfamilyfarm.com/blog';
const newsletterQrAssets = new Map([
  [newsletterBlogUrl, 'full-farm-csa-blog-qr.png'],
  ['https://26403a96.sibforms.com/serve/MUIFAO6un1rBGN4adXErvqOWXCxkIWYPp1GIkQZGOieBeVsNZJpLVfHfCQO-DJIv0x77pReGzdXSConcwkFsGL9CBYUwql0kaEMYtGUWzqLNsC8iqevT2lzdKON8f-8gxdSeufM1N3QVHNRhrITCTeHyqby2gwDa8oRhao_1YDx_MzmRDnqfCKRhxdeWZDxwXyRoHb6G1wGAIR_d',
    'full-farm-csa-email-signup-qr.png'],
]);
const orderSlipLogo = path.join(__dirname, 'logo.png');
const letter = { width: 612, height: 792 };
const slipColors = { text: '#202823', accent: '#29452f', panel: '#ebf0e8', rule: '#aebbac', highlight: '#f8df6b' };
const slipGroups = ['Frozen', 'Dairy', 'Tote'];
const slipOrderSort = new Intl.Collator('en-US', { sensitivity: 'accent' });
const slipDate = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC', weekday: 'long', month: 'short', day: 'numeric', year: 'numeric',
});
const standardSlip = { margin: 37, itemSize: 10.5, rowPadding: 4.5, groupGap: 10, logo: 78 };
const snugSlip = { margin: 37, itemSize: 10.5, rowPadding: 2.5, groupGap: 7, logo: 62 };
const denseSlip = { margin: 30, itemSize: 9, rowPadding: 0.65, groupGap: 4, logo: 50 };
const slipLayouts = [
  [standardSlip, 'full'],
  [standardSlip, 'compact'],
  [standardSlip, 'text'],
  [snugSlip, 'text'],
  [denseSlip, 'text'],
  [denseSlip, 'none'],
];

function clean(value) {
  return String(value ?? '').trim();
}

function publicSignupUrl(value) {
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) {
      return url.href;
    }
  } catch {
    // A blank or invalid setting has no web destination.
  }
  return '';
}

async function getNewsletter() {
  const configured = clean(process.env.FULL_FARM_NEWSLETTER_URL ?? newsletterBlogUrl);
  const url = publicSignupUrl(configured);
  if (configured && !url) {
    console.warn('[delivery_orders] Invalid FULL_FARM_NEWSLETTER_URL. Using email signup.');
  }
  const destination = url || newsletterMailto;
  const shortUrl = url && publicSignupUrl(clean(process.env.FULL_FARM_NEWSLETTER_SHORT_URL));
  const asset = newsletterQrAssets.get(destination);
  const qrPath = asset && path.join(__dirname, 'images', asset);
  let qr;
  try {
    qr = qrPath && fs.existsSync(qrPath)
      ? qrPath
      : await QRCode.toBuffer(destination, { margin: 4, scale: 8, errorCorrectionLevel: 'M' });
  } catch (error) {
    console.warn(`[delivery_orders] Newsletter QR unavailable. ${error.message}`);
  }

  return {
    destination,
    qr,
    fallback: shortUrl ? shortUrl.replace(/^https?:\/\//, '').replace(/\/$/, '') : '',
    fallbackLink: shortUrl,
  };
}

function formatPackingNumber(value) {
  const number = clean(value);
  return /^[-+]?\d+\.\d+$/.test(number) ? number.replace(/0+$/, '').replace(/\.$/, '') : number;
}

function packingQuantity(row) {
  const quantity = formatPackingNumber(row.Quantity);
  const packages = formatPackingNumber(row['# of Items']);
  // Local Line can export a unit quantity of one with a separate package count.
  if (!quantity || (quantity === '1' && Number(packages) > 1)) return packages;
  return quantity;
}

function fulfillmentTime(row, homeDelivery) {
  if (homeDelivery && clean(row['Fulfillment - Delivery Window'])) {
    return clean(row['Fulfillment - Delivery Window']);
  }
  const delivery = [row['Fulfillment - Delivery Start Time'], row['Fulfillment - Delivery End Time']];
  const pickup = [row['Fulfillment - Pickup Start Time'], row['Fulfillment - Pickup End Time']];
  const [start, end] = (homeDelivery && delivery.some(value => clean(value)) ? delivery : pickup)
    .map(value => clean(value).replace(/^0(\d:)/, '$1').replace(/\s*(am|pm)$/i, (_, period) => ` ${period.toLowerCase()}`));
  if (start && end && start !== end) return `${start} - ${end}`;
  return start || end;
}

function fulfillmentAddress(row) {
  return clean(row['Fulfillment Address']) || [
    row['Fulfillment Street Address'], row['Fulfillment City'],
    [row['Fulfillment State'], row['Fulfillment ZIP Code']].map(clean).filter(Boolean).join(' '),
  ].map(clean).filter(Boolean).join(', ');
}

function buildSlipOrders(rows, vendorOrder) {
  const orders = new Map();
  const vendorRanks = new Map(vendorOrder.map(({ vendor }, index) => [vendor, index]));

  for (const row of rows) {
    const id = clean(row.Order || row['\ufeffOrder']);
    const firstName = clean(row['First Name']);
    const lastName = clean(row['Last Name']);
    const name = [firstName, lastName].filter(Boolean).join(' ') || clean(row.Customer);
    const site = clean(row['Fulfillment Name']);
    const address = fulfillmentAddress(row);
    const date = clean(row['Fulfillment Date']);
    const legacyKey = [clean(row.Email) || name, date, site, address].map(value => value.toLowerCase());
    const key = id ? `order:${id}` : `fulfillment:${JSON.stringify(legacyKey)}`;
    const type = clean(row['Fulfillment Type']).toLowerCase();
    const homeDelivery = type === 'delivery' || (!type && /\bhome delivery\b/i.test(site));
    if (!orders.has(key)) {
      const pickupDate = pickupDayKey(date);
      orders.set(key, {
        id, name, firstName, lastName, site, address, homeDelivery, pickupDate,
        fulfillmentLabel: site || (homeDelivery ? 'Home delivery' : ''),
        date: pickupDate ? slipDate.format(new Date(pickupDate)).replace(',', '') : date,
        pickupSiteId: clean(row['Fulfillment Strategy ID'] || row['Pickup Site ID']),
        priceListId: clean(row['Price List ID']),
        time: fulfillmentTime(row, homeDelivery),
        phone: clean(row.Phone),
        email: clean(row.Email),
        directions: new Set(),
        instructions: new Set(),
        items: [],
      });
    }
    const order = orders.get(key);
    order.phone ||= clean(row.Phone);
    order.email ||= clean(row.Email);
    order.address ||= address;
    order.time ||= fulfillmentTime(row, homeDelivery);
    for (const value of [row['About This Customer'], row['Delivery Instructions']].map(clean).filter(Boolean)) {
      order.directions.add(value);
    }
    for (const value of [row['Customer Note'], row['Order Note']].map(clean).filter(Boolean)) {
      order.instructions.add(value);
    }

    if (clean(row.Category) === 'Membership') continue;
    const product = clean(row.Product);
    const variant = clean(row['Package Name']);
    const quantity = packingQuantity(row);
    const vendor = clean(row.Vendor);
    // Historical exports can contain a blank financial row with no product to pack.
    if (!product && !variant && !quantity && !vendor && !clean(row['Product ID'])) continue;

    const disposition = computeDispositionForRow(row, MANUAL_DISPOSITIONS, MANUAL_DISPOSITIONS_LOWER);
    const boxName = getBoxContentName(row.Category);
    const packingNotes = clean(row['Back Office Note']).split(/\s+\|\s+/)
      .filter(note => /\b(?:pack(?:ed)? separately|packing instructions?|substitut\w*|missing|out of stock|(?:packing|delivery) note|delivery instructions?)\b/i.test(note) &&
        !note.startsWith('Box Contents from '));
    const notes = new Set([
      boxName && `From ${boxName}`, clean(row['Packing Instructions']), clean(row['Item Note']), ...packingNotes,
    ].filter(Boolean));
    order.items.push({
      name: [product, variant].filter(Boolean).join(' · '),
      sortName: `${product} - ${variant}`,
      quantity: [quantity, clean(row['Item Unit'])].filter(Boolean).join(' '),
      vendor,
      notes,
      group: slipGroups.find(group => group.toLowerCase() === disposition),
    });
  }

  const { compare } = slipOrderSort;
  const packingOrders = [...orders.values()].filter(order => order.items.length);
  packingOrders.sort((a, b) =>
    compare(a.fulfillmentLabel, b.fulfillmentLabel) ||
    compare(a.lastName || a.name, b.lastName || b.name) ||
    compare(a.firstName, b.firstName) ||
    compare(a.email, b.email)
  );
  for (const order of packingOrders) {
    // Preserve the packing order by vendor rank, then the original product and package sort key.
    order.items.sort((a, b) =>
      (vendorRanks.get(a.vendor) ?? vendorOrder.length) - (vendorRanks.get(b.vendor) ?? vendorOrder.length) ||
      (a.sortName < b.sortName ? -1 : a.sortName > b.sortName ? 1 : 0)
    );
    order.groups = slipGroups.map(group => ({ name: group, items: order.items.filter(item => item.group === group) }))
      .filter(group => group.items.length);
  }
  return packingOrders;
}

function pickupReminder(order) {
  if (order.homeDelivery) return '';
  if (/^farm(?:\s*-\s*|\s+)(?:tuesday|friday)$/i.test(order.site)) {
    return 'At pickup, find all items in the walk-in cooler (follow signs).';
  }
  const present = new Set(order.groups.map(group => group.name));
  const containers = [['Tote', 'tote'], ['Frozen', 'meat cooler'], ['Dairy', 'dairy cooler']]
    .filter(([group]) => present.has(group)).map(([, container]) => container);
  if (!containers.length) return '';
  return `At pickup, check your ${new Intl.ListFormat('en-US').format(containers)}.`;
}

function measureOrderSlip(doc, order, newsletter, style, panel, nextPickup, holiday) {
  const { margin, itemSize, rowPadding, groupGap, logo } = style;
  const compact = style !== standardSlip;
  const width = letter.width - margin * 2;
  const drawings = [];
  let y = margin;

  function textAt(text, x, top, availableWidth, size, options = {}) {
    if (!text) return 0;
    const { bold, color = slipColors.text, align, link } = options;
    const font = bold ? 'Helvetica-Bold' : 'Helvetica';
    const textOptions = { width: availableWidth, align, link };
    const height = doc.font(font).fontSize(size).heightOfString(text, textOptions);
    drawings.push(() => doc.font(font).fontSize(size).fillColor(color)
      .text(text, x, top, { ...textOptions, height: Infinity }));
    return height;
  }

  function line(text, size, options, gap = 0) {
    if (text) y += textAt(text, margin, y, width, size, options) + gap;
  }

  const headerX = margin + logo + (compact ? 11 : 16);
  const headerWidth = letter.width - margin - headerX;
  const headerLine = (text, size, color, gap = 0) => {
    if (text) y += textAt(text, headerX, y, headerWidth, size, { color }) + gap;
  };
  drawings.push(() => doc.image(orderSlipLogo, margin, margin, { width: logo, height: logo }));
  let nameWidth = headerWidth;
  let boxBottom = margin;
  if (order.fulfillmentLabel) {
    const labelSize = compact ? 12 : 14;
    const paddingX = 10;
    const paddingY = 6;
    doc.font('Helvetica-Bold').fontSize(labelSize);
    const labelWidth = doc.widthOfString(order.fulfillmentLabel);
    const boxWidth = Math.min(Math.max(82, Math.ceil(labelWidth) + paddingX * 2 + 4), width * 0.42);
    const boxX = margin + width - boxWidth;
    const boxTop = margin + (compact ? 1 : 3);
    const boxDrawingIndex = drawings.length;
    const labelHeight = textAt(order.fulfillmentLabel, boxX + paddingX, boxTop + paddingY,
      boxWidth - paddingX * 2, labelSize, { bold: true, color: slipColors.accent, align: 'center' });
    const boxHeight = labelHeight + paddingY * 2;
    drawings.splice(boxDrawingIndex, 0, () => doc.roundedRect(boxX, boxTop, boxWidth, boxHeight, 4)
      .lineWidth(0.8).fillAndStroke(slipColors.panel, slipColors.accent));
    nameWidth = boxX - headerX - 12;
    boxBottom = boxTop + boxHeight;
  }
  y += compact ? 1 : 3;
  headerLine('Your Full Farm Order', compact ? 9 : 10, slipColors.accent, 2);
  const name = order.name || (order.id ? `Order ${order.id}` : 'Member order');
  y += textAt(name, headerX, y, nameWidth, compact ? 23 : 28) + 2;
  y = Math.max(y, boxBottom + 2);
  headerLine([order.time, order.date].filter(Boolean).join(' '), compact ? 9 : 10);
  headerLine(order.address, compact ? 9 : 10);
  y = Math.max(y, margin + logo) + (compact ? groupGap : 13);

  const detailSize = compact ? 9 : 10;
  const shownDetails = new Set();
  const detail = (label, value) => {
    if (!value || shownDetails.has(value)) return;
    line(`${label}: ${value}`, detailSize, {}, 2);
    shownDetails.add(value);
  };
  detail('Contact', order.phone || (order.homeDelivery ? order.email : ''));
  for (const value of order.directions) detail('Directions', value);
  for (const value of order.instructions) detail('Customer Notes', value);
  if (shownDetails.size) y += compact ? 1 : 3;

  const inset = compact ? 7 : 10;
  const vendorX = margin + width * 0.65;
  const minQuantityWidth = width * 0.105 - inset;
  doc.font('Helvetica-Bold').fontSize(itemSize);
  const quantityWidth = order.items.reduce((widest, item) => Math.max(widest,
    Math.min(doc.widthOfString(item.quantity) + 1, width * 0.22)), minQuantityWidth);
  const quantityX = vendorX - inset - quantityWidth;
  const packedWidth = compact ? 37 : 43;
  const packedX = margin + width - packedWidth;
  const checkSize = compact ? 10 : 11;
  const checkX = packedX + (packedWidth - checkSize) / 2;
  const itemX = margin + inset;
  const productWidth = quantityX - itemX - inset;
  const vendorWidth = packedX - vendorX - inset;

  for (const group of order.groups) {
    const headingHeight = compact ? (style === denseSlip ? 15 : 19) : 25;
    const headingY = y;
    drawings.push(() => doc.roundedRect(margin, headingY, width, headingHeight, 4).fill(slipColors.panel));
    textAt(group.name, itemX, headingY + (compact ? 2 : 4), productWidth, compact ? 11 : 14,
      { color: slipColors.accent });
    for (const [label, x, columnWidth] of [
      ['QTY', quantityX, quantityWidth], ['VENDOR', vendorX, vendorWidth], ['PACKED', packedX, packedWidth],
    ]) {
      textAt(label, x, headingY + (compact ? 3 : 8), columnWidth, 8,
        { color: slipColors.accent, align: label === 'PACKED' ? 'center' : 'left' });
    }
    y += headingHeight;

    for (const item of group.items) {
      const top = y + rowPadding;
      let productHeight = textAt(item.name, itemX, top, productWidth, itemSize);
      for (const note of item.notes) {
        productHeight += textAt(note, itemX, top + productHeight, productWidth, detailSize);
      }
      const quantityHeight = textAt(item.quantity, quantityX, top, quantityWidth, itemSize, { bold: true });
      const vendorHeight = textAt(item.vendor, vendorX, top, vendorWidth, itemSize);
      const rowHeight = Math.max(productHeight, quantityHeight, vendorHeight, checkSize) + rowPadding * 2;
      const checkY = y + (rowHeight - checkSize) / 2;
      y += rowHeight;
      const ruleY = y;
      drawings.push(() => {
        doc.rect(checkX, checkY, checkSize, checkSize).lineWidth(0.75).stroke(slipColors.text);
        doc.moveTo(margin, ruleY).lineTo(margin + width, ruleY).lineWidth(0.35).stroke(slipColors.rule);
      });
    }
    y += groupGap;
  }

  const pickup = pickupReminder(order);
  const missing = `Missing something? Email ${farmEmail} for a credit.`;
  if (panel === 'none') {
    line([pickup, `Missing items? ${farmEmail}.`].filter(Boolean).join(' '), 9);
  } else {
    line(pickup, compact ? 9 : 10.5, {}, 4);
    line(missing, detailSize, {});
  }
  if (holiday) {
    y += compact ? 4 : 6;
    line(holiday.heading, detailSize, { bold: true, color: slipColors.accent }, 1);
    for (const text of holiday.lines) line(text, detailSize);
  }
  if (panel !== 'none') {
    if (nextPickup) {
      const [heading, date] = nextPickup;
      const headingWidth = doc.font('Helvetica-Bold').fontSize(detailSize).widthOfString(heading);
      const dateWidth = doc.font('Helvetica').fontSize(detailSize).widthOfString(date);
      if (Math.max(headingWidth, dateWidth) < width - 1) {
        y += 6;
        line(heading, detailSize, { bold: true, color: slipColors.accent }, 1);
        line(date, detailSize);
      }
    }
    const mode = !newsletter.qr && panel === 'compact' ? 'text' : panel;
    const qrSize = newsletter.qr ? { full: 78, compact: 60 }[mode] || 0 : 0;
    const panelTop = y + (compact ? 5 : 9);
    const padding = mode === 'full' ? 10 : mode === 'compact' ? 6 : 0;
    const scanLabel = ['Scan to get the', 'newsletter by email'];
    const newsletterTitle = 'This week at Full Farm';
    const scanX = margin + padding;
    doc.font('Helvetica-Bold').fontSize(9);
    const scanWidth = qrSize ? Math.max(...scanLabel.map(text => doc.widthOfString(text))) + 12 : 0;
    const scanHeight = qrSize ? doc.heightOfString(scanLabel.join('\n'), { width: scanWidth }) + 8 : 0;
    const qrX = scanX + scanWidth + 18;
    const qrY = panelTop + padding;
    const textX = qrSize ? qrX + qrSize + 14 : scanX;
    const textWidth = margin + width - padding - textX;
    const panelDrawingsStart = drawings.length;
    y = qrY + (qrSize ? (mode === 'full' ? 14 : 24) : 0);
    if (mode === 'full') {
      y += textAt(newsletterTitle, textX, y, textWidth, 16,
        { color: slipColors.accent, link: newsletter.destination }) + 3;
      y += textAt('See what’s in season, what’s on sale,\nand what’s happening on the farm.',
        textX, y, textWidth, 10.5);
      if (newsletter.fallback) {
        y += 4 + textAt(newsletter.fallback, textX, y + 4, textWidth, detailSize,
          { color: slipColors.accent, link: newsletter.fallbackLink });
      }
    } else {
      const invitation = [newsletterTitle, newsletter.fallback].filter(Boolean).join(' · ');
      y += textAt(invitation, textX, y, textWidth, detailSize,
        { color: slipColors.accent, link: newsletter.destination });
    }
    y = Math.max(y, qrY + qrSize) + 5;
    y += textAt(`Want help signing up? Call us at 541-321-0925 or email at ${farmEmail}`,
      scanX, y, width - padding * 2, detailSize) + padding;
    if (padding) {
      const panelHeight = y - panelTop;
      drawings.splice(panelDrawingsStart, 0, () => doc.roundedRect(margin, panelTop, width, panelHeight, 7)
        .fill(slipColors.panel));
    }
    if (qrSize) {
      const arrowY = qrY + qrSize / 2;
      const scanY = arrowY - scanHeight / 2;
      const arrowTip = qrX - 3;
      drawings.push(() => {
        doc.roundedRect(scanX, scanY, scanWidth, scanHeight, 3).fill(slipColors.highlight);
        doc.link(scanX, scanY, scanWidth, scanHeight, newsletter.destination);
        doc.save().lineWidth(1).lineCap('round').lineJoin('round')
          .moveTo(scanX + scanWidth + 3, arrowY).lineTo(arrowTip, arrowY)
          .moveTo(arrowTip - 2.5, arrowY - 2.5).lineTo(arrowTip, arrowY).lineTo(arrowTip - 2.5, arrowY + 2.5)
          .stroke(slipColors.accent).restore();
        doc.image(newsletter.qr, qrX, qrY, {
          width: qrSize, height: qrSize, link: newsletter.destination,
        });
      });
      textAt(scanLabel.join('\n'), scanX, scanY + 4, scanWidth, 9, { bold: true, align: 'center' });
    }
  }

  return { bottom: y, draw: () => drawings.forEach(draw => draw()) };
}

async function writeDeliveryOrderPDF(filename) {
  const rows = [];
  const [vendorOrder, newsletter] = await Promise.all([
    readVendorOrder(path.join(__dirname, 'vendor_order.csv')),
    getNewsletter(),
    pipeline(fs.createReadStream(filename), fastcsv.parse({ headers: true, ignoreEmpty: true }),
      async source => { for await (const row of source) rows.push(row); }),
  ]);
  const orders = buildSlipOrders(rows, vendorOrder);
  const pickupReminders = await loadPickupReminders(orders);
  const pdfPath = 'data/delivery_order.pdf';
  const doc = new PDFDocument({
    autoFirstPage: false, size: 'LETTER', layout: 'portrait', margin: 0,
    info: { Title: 'Your Full Farm Order' },
  });
  // PDFKit can measure text without a page when position and text widths are supplied.
  doc.x = 0;
  doc.y = 0;
  const skippedOrders = [];
  let pageCount = 0;
  for (const order of orders) {
    let fitted;
    const holiday = order.pickupDate >= holidayNotice.firstFulfillmentDate &&
      order.pickupDate <= holidayNotice.lastFulfillmentDate ? holidayNotice : null;
    for (const [style, panel] of slipLayouts) {
      const nextPickup = style === standardSlip ? pickupReminders.get(order) : null;
      const bottom = letter.height - style.margin;
      let layout = measureOrderSlip(doc, order, newsletter, style, panel, nextPickup, holiday);
      if (layout.bottom > bottom && nextPickup) {
        layout = measureOrderSlip(doc, order, newsletter, style, panel, null, holiday);
      }
      if (layout.bottom > bottom && holiday && panel === 'none') {
        layout = measureOrderSlip(doc, order, newsletter, style, panel);
      }
      if (layout.bottom <= bottom) {
        fitted = layout;
        break;
      }
    }
    if (!fitted) {
      const identity = order.id ? `Order ${order.id}` : [order.name || 'Unnamed order', order.site || order.address].filter(Boolean).join(' · ');
      const warning = `${identity}${order.date ? ` (${order.date})` : ''} exceeds the one-page limit (${order.items.length} items).`;
      skippedOrders.push(warning);
      console.warn(`[delivery_orders] ${warning}`);
      continue;
    }
    doc.addPage();
    fitted.draw();
    pageCount++;
  }
  doc.end();
  if (pageCount) {
    await pipeline(doc, fs.createWriteStream(pdfPath));
    console.log(`Delivery order PDF created with ${pageCount} page(s).`);
  }
  return { pdfPath: pageCount ? pdfPath : null, pageCount, skippedOrders };
}

// Build customer delivery orders (picklists)
async function delivery_order(fullfillmentDateStart, fullfillmentDateEnd, testing = false) {
  try {
    console.log("running delivery_order builder");

    // 🔹 Download (or reuse) the orders CSV via utilities helper
    let overwriteExisting = true; // change to false if you ever want to reuse existing file

    // when i test i don't want to the overwrite feature
    if (testing) overwriteExisting = false;

    const orders_file_path = await utilities.downloadOrdersCsv(
      fullfillmentDateStart,
      fullfillmentDateEnd,
      overwriteExisting
    );

    console.log('Downloaded file path:', orders_file_path);
    const operational_orders_file_path = await boxContents.expandOrderRowsWithBoxContents(
      orders_file_path
    );
    console.log('Operational orders file path:', operational_orders_file_path);

    // ---------- Customer Notes PDF ----------
    try {
      const customer_note_pdf = await writeCustomerNotePDF(operational_orders_file_path, fullfillmentDateEnd);

      const emailOptions = {
        to: "fullfarmcsa@deckfamilyfarm.com",
        cc: "jdeck88@gmail.com, deckfamilyfarm@gmail.com",
        subject: 'FFCSA Reports: Customer Notes for ' + fullfillmentDateEnd,
        text: "Please see the attached file with customer notes.",
        attachments: [
          {
            filename: 'customer_notes.pdf',
            content: fs.readFileSync(customer_note_pdf),
          },
        ],
      };

      // 🔹 Testing mode: send ONLY to John
      if (testing) {
        emailOptions.to = "jdeck88@gmail.com";
        delete emailOptions.cc;
      }

      await utilities.sendEmail(emailOptions);
    } catch (error) {
      console.error("Error in writeCustomerNotePDF:", error);
      utilities.sendErrorEmail(error);
    }

    // ---------- Delivery Orders PDF ----------
    try {
      const { pdfPath, pageCount, skippedOrders } = await writeDeliveryOrderPDF(operational_orders_file_path);
      const report = [
        pdfPath ? `The delivery order PDF contains ${pageCount} page${pageCount === 1 ? '' : 's'}.` : 'No delivery order slips were generated.',
        ...skippedOrders,
      ].join('\n');

      const emailOptions = {
        to: "fullfarmcsa@deckfamilyfarm.com",
        cc: "jdeck88@gmail.com",
        subject: 'FFCSA Reports: Delivery Orders for ' + fullfillmentDateEnd,
        text: report,
        attachments: pdfPath ? [
          {
            filename: 'delivery_orders.pdf',
            content: fs.readFileSync(pdfPath),
          },
        ] : [],
      };

      if (testing) {
        emailOptions.to = "jdeck88@gmail.com";
        delete emailOptions.cc;
      }

      await utilities.sendEmail(emailOptions);
    } catch (error) {
      console.error("Error in writeDeliveryOrderPDF:", error);
      utilities.sendErrorEmail(error);
    }

    // ---------- Setup PDF ----------
    try {
      const setup_pdf = await writeSetupPDF(operational_orders_file_path, fullfillmentDateEnd);

      const emailOptions = {
        to: "fullfarmcsa@deckfamilyfarm.com",
        cc: "jdeck88@gmail.com",
        subject: 'FFCSA Reports: Setup Instructions for ' + fullfillmentDateEnd,
        text: "Please see the attached file.  Reports are generated twice per week in advance of fullfillment dates.",
        attachments: [
          {
            filename: 'setup.pdf',
            content: fs.readFileSync(setup_pdf),
          },
        ],
      };

      if (testing) {
        emailOptions.to = "jdeck88@gmail.com";
        delete emailOptions.cc;
      }

      await utilities.sendEmail(emailOptions);
    } catch (error) {
      console.error("Error in writeSetupPDF:", error);
      utilities.sendErrorEmail(error);
    }

    // ---------- Labels PDF ----------
    try {
      console.log("starting writeLabelPDF");
      const labelPdfPath = await writeLabelPDF(operational_orders_file_path);

      const emailOptions = {
        to: "fullfarmcsa@deckfamilyfarm.com",
        cc: "jdeck88@gmail.com",
        subject: 'FFCSA Reports: Labels for ' + fullfillmentDateEnd,
        text: "Attached are the delivery labels.",
        attachments: [
          {
            filename: 'labels.pdf',
            content: fs.readFileSync(labelPdfPath),
          },
        ],
      };

      if (testing) {
        emailOptions.to = "jdeck88@gmail.com";
        delete emailOptions.cc;
      }

      await utilities.sendEmail(emailOptions);
    } catch (error) {
      console.error("Error in writeLabelPDF:", error);
      utilities.sendErrorEmail(error);
    }

  } catch (error) {
    console.error('An error occurred in delivery_order:', error);
    utilities.sendErrorEmail(error);
  } finally {
    utilities.closeEmailTransport();
  }
}
   
/*
// Run the delivery_order script
const fullfillmentDateObject = {
  start: '2026-01-31',
  end: '2026-01-31',
  date: '2026-01-31'
};
*/

if (require.main === module) {
  const fullfillmentDateObject = utilities.getConfiguredFullfillmentDate();
  const TESTING = utilities.getTestingMode(false);
  delivery_order(fullfillmentDateObject.start, fullfillmentDateObject.end, TESTING);
}

module.exports = { delivery_order };
