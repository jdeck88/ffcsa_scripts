const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { findNewSignups, findStatusChanges } = require('./status_change');

test('reports membership changes by plan number when customer emails change', t => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'status-change-'));
	t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
	const header = 'Plan #,Customer,Email,Status,Price List';
	const oldFile = path.join(directory, 'previous.csv');
	const newFile = path.join(directory, 'current.csv');
	fs.writeFileSync(oldFile, [
		header,
		'101,Member A,old@example.com,Cancelled,Become a Member',
		'102,Member A,old@example.com,Cancelled,Become a Member',
		'103,Member B,b-old@example.com,Active,Become a Member',
	].join('\r\n'));
	fs.writeFileSync(newFile, [
		header,
		'101,Member A,new@example.com,Cancelled,Become a Member',
		'102,Member A,new@example.com,Cancelled,Become a Member',
		'103,Member B,b-new@example.com,Cancelled,Become a Member',
		'104,Member A,new@example.com,Active,Become a Member',
		'105,Member A,new@example.com,Active,Become a Member',
		'106,Member A,new@example.com,Active,Another Price List',
	].join('\r\n'));

	assert.deepEqual(findStatusChanges(oldFile, newFile), {
		cancelledCustomers: [{ plan: '103', customer: 'Member B', email: 'b-new@example.com' }],
		newPlans: [
			{ plan: '104', customer: 'Member A', email: 'new@example.com' },
			{ plan: '105', customer: 'Member A', email: 'new@example.com' },
		],
	});
});

test('includes an in-progress signup once and prefers a plan already listed for the same email', () => {
	const start = '2026-11-30';
	const end = '2026-12-06';
	const lead = {
		email: 'returning@example.com',
		firstName: 'Returning',
		lastName: 'Member',
		planLabel: 'The Forager',
		status: 'in_progress',
		submittedAt: new Date('2026-12-05T11:25:43Z'),
	};
	const leads = [
		{ ...lead, email: 'next-week@example.com', submittedAt: new Date('2026-12-07T08:00:00Z') },
		{ ...lead, email: 'sunday@example.com', submittedAt: new Date('2026-12-07T07:59:59Z') },
		{ ...lead, email: 'member-with-plan@example.com' },
		lead,
		{ ...lead, email: 'Returning@Example.com', status: 'new', submittedAt: new Date('2026-12-03T13:00:00Z') },
		{ ...lead, email: 'lost@example.com', status: 'lost' },
		{ ...lead, email: 'prior-week@example.com', submittedAt: new Date('2026-11-30T07:59:59Z') },
	];
	const newPlans = [{ email: ' Member-with-plan@Example.com ', plan: '807' }];

	assert.deepEqual(findNewSignups(leads, newPlans, { start, end }), [
		{ email: 'sunday@example.com', customer: 'Returning Member', plan: 'The Forager', status: 'in progress' },
		{ email: 'returning@example.com', customer: 'Returning Member', plan: 'The Forager', status: 'in progress' },
	]);
});
