const fs = require('fs');
const { isBecomeAMemberPriceList } = require('./subscription_price_lists');

function parseCsvLine(line) {
	const columns = [];
	let current = '';
	let quoted = false;

	for (let i = 0; i < line.length; i++) {
		const char = line[i];
		if (char === '"') {
			if (quoted && line[i + 1] === '"') {
				current += '"';
				i++;
			} else {
				quoted = !quoted;
			}
		} else if (char === ',' && !quoted) {
			columns.push(current);
			current = '';
		} else {
			current += char;
		}
	}
	columns.push(current);
	return columns;
}

function normalizeHeader(column) {
	return String(column || '').replace(/^\uFEFF/, '').trim().toLowerCase();
}

function getColumnIndex(header, name) {
	return header.findIndex(column => normalizeHeader(column) === name);
}

function readMembershipPlans(filePath) {
	const [headerLine, ...lines] = fs.readFileSync(filePath, 'utf8').trim().split(/\r?\n/);
	const header = parseCsvLine(headerLine);
	const planIndex = getColumnIndex(header, 'plan #');
	const priceListIndex = getColumnIndex(header, 'price list');
	const statusIndex = getColumnIndex(header, 'status');
	const emailIndex = getColumnIndex(header, 'email');
	const customerIndex = getColumnIndex(header, 'customer');
	const plans = new Map();

	for (const line of lines) {
		const columns = parseCsvLine(line);
		if (!isBecomeAMemberPriceList(columns[priceListIndex])) continue;
		const plan = columns[planIndex]?.trim();
		if (!plan) continue;

		plans.set(plan, {
			status: columns[statusIndex]?.trim().toLowerCase(),
			details: { email: columns[emailIndex], plan, customer: columns[customerIndex] },
		});
	}

	return plans;
}

function findStatusChanges(oldFilePath, newFilePath) {
	const oldPlans = readMembershipPlans(oldFilePath);
	const currentPlans = readMembershipPlans(newFilePath);
	const cancelledCustomers = [];
	const newPlans = [];

	for (const [plan, previous] of oldPlans) {
		const current = currentPlans.get(plan);
		if (current?.status === 'cancelled' && previous.status !== 'cancelled') {
			cancelledCustomers.push(current.details);
		}
	}

	for (const [plan, current] of currentPlans) {
		if (!oldPlans.has(plan)) {
			newPlans.push(current.details);
		}
	}

	return { cancelledCustomers, newPlans };
}

function sendStatusChangeReport() {
	require('dotenv').config();
	const utilities = require('./utilities');
	const priorWeek = utilities.getPreviousWeek(utilities.getToday());
	const { cancelledCustomers, newPlans } = findStatusChanges(
		`data/subscribers_${priorWeek.sundaystart}.csv`,
		`data/subscribers_${priorWeek.end}.csv`
	);

	const subject = `FFCSA Reports: New and Cancelled Plans ${priorWeek.start} to ${priorWeek.end}`;

	const cancelledCustomersText = cancelledCustomers.map(customer => `Email: ${customer.email}, Plan: ${customer.plan}, Customer: ${customer.customer}`).join('\n');
	const newPlansText = newPlans.map(plan => `Email: ${plan.email}, Plan: ${plan.plan}, Customer: ${plan.customer}`).join('\n');

	const textString = `
New plans:
	${newPlansText}

Cancelled plans:
	${cancelledCustomersText}
`;

	setTimeout(() => utilities.sendEmail({
		to: "fullfarmcsa@deckfamilyfarm.com",
		cc: "jdeck88@gmail.com",
		subject,
		text: textString
	}), 1000);
}

if (require.main === module) {
	sendStatusChangeReport();
}

module.exports = { findStatusChanges };
