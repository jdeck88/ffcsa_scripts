const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { parse } = require('dotenv');

async function readSignupLeads({ start, end }) {
	const storeRoot = path.resolve(process.env.CSA_STORE_ROOT || path.join(__dirname, '../../csa-store'));
	const settings = parse(fs.readFileSync(path.join(storeRoot, '.env')));
	const storeRequire = createRequire(path.join(storeRoot, 'apps/api/package.json'));
	const mysql = storeRequire('mysql2/promise');
	const connection = await mysql.createConnection({
		host: settings.STORE_DB_HOST,
		port: Number(settings.STORE_DB_PORT || 3306),
		user: settings.STORE_DB_USER,
		password: settings.STORE_DB_PASSWORD,
		database: settings.STORE_DB_DATABASE || 'store',
		timezone: 'Z',
		connectTimeout: 10000,
	});

	try {
		// Fetch a UTC range covering the Pacific report week, including its final evening.
		const [rows] = await connection.execute({
			sql: `SELECT email, first_name AS firstName, last_name AS lastName,
				COALESCE(NULLIF(TRIM(selected_plan_label), ''), selected_plan) AS planLabel,
				status, submitted_at AS submittedAt
				FROM subscribe_leads
				WHERE submitted_at >= ? AND submitted_at < DATE_ADD(?, INTERVAL 2 DAY)
				ORDER BY submitted_at DESC, id DESC`,
			timeout: 10000,
		}, [start, end]);
		return rows;
	} finally {
		await connection.end();
	}
}

module.exports = { readSignupLeads };
