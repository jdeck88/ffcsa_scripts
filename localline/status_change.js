const fs = require('fs');
const { isBecomeAMemberPriceList } = require('./subscription_price_lists');
const { readSignupLeads } = require('./subscription_signups');

const pacificDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Los_Angeles' });
const signupStatuses = new Map([
	['new', 'new'],
	['in_progress', 'in progress'],
	['won', 'won'],
]);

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

function findNewSignups(leads, newPlans, { start, end }) {
	const reportedEmails = new Set(newPlans.map(plan => plan.email?.trim().toLowerCase()));
	const signups = [];

	// Leads are ordered newest first so repeat submissions use the latest eligible signup.
	for (const lead of leads) {
		const status = signupStatuses.get(lead.status);
		const email = lead.email?.trim();
		if (!status || !email || reportedEmails.has(email.toLowerCase())) continue;
		const date = pacificDate.format(lead.submittedAt);
		if (date < start || date > end) continue;

		reportedEmails.add(email.toLowerCase());
		signups.push({ email, customer: `${lead.firstName} ${lead.lastName}`, plan: lead.planLabel, status });
	}

	return signups;
}

async function buildStatusChangeReport(priorWeek) {
	const { cancelledCustomers, newPlans } = findStatusChanges(
		`data/subscribers_${priorWeek.sundaystart}.csv`,
		`data/subscribers_${priorWeek.end}.csv`
	);

	const subject = `FFCSA Reports: New and Cancelled Plans ${priorWeek.start} to ${priorWeek.end}`;

	const cancelledRows = cancelledCustomers.map(customer => `Email: ${customer.email}, Plan: ${customer.plan}, Customer: ${customer.customer}`);
	const newRows = newPlans.map(plan => `Email: ${plan.email}, Plan: ${plan.plan}, Customer: ${plan.customer}`);
	try {
		const leads = await readSignupLeads(priorWeek);
		for (const signup of findNewSignups(leads, newPlans, priorWeek)) {
			newRows.push(`Email: ${signup.email}, Signup: ${signup.plan || 'Membership'} (${signup.status}), Customer: ${signup.customer}`);
		}
	} catch (error) {
		console.error('CSA Store signup lookup failed:', error.code || error.name);
		newRows.push('CSA Store signups unavailable for this report.');
	}

	const text = `
New plans and signups:
${newRows.join('\n')}

Cancelled plans:
${cancelledRows.join('\n')}
`;
	return { subject, text };
}

async function sendStatusChangeReport() {
	require('dotenv').config();
	const utilities = require('./utilities');
	const priorWeek = utilities.getPreviousWeek(utilities.getToday());
	const report = await buildStatusChangeReport(priorWeek);
	try {
		await utilities.sendEmail({
			to: 'fullfarmcsa@deckfamilyfarm.com',
			cc: 'jdeck88@gmail.com',
			...report,
		});
	} finally {
		utilities.closeEmailTransport();
	}
}

if (require.main === module) {
	sendStatusChangeReport().catch(error => {
		console.error(error);
		process.exitCode = 1;
	});
}

module.exports = { buildStatusChangeReport, findNewSignups, findStatusChanges };
