const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { findStatusChanges } = require('./status_change');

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
