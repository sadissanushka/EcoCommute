import path from 'path';
import { Pool } from 'pg';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(__dirname, '../../../.env') });
dotenv.config();

/**
 * Creates or updates a demo company whose email domains come from DEMO_EMAIL_DOMAINS,
 * so the team can register and receive OTP codes with real inboxes.
 *
 *   DEMO_EMAIL_DOMAINS="gmail.com,outlook.com" npm run seed:demo-domains
 *
 * Optional: DEMO_COMPANY_NAME (default "EcoCommute Demo").
 * Running it again replaces the demo company's domain list; an empty list clears it.
 */

const DOMAIN_PATTERN = /^(?=.{3,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function parseDemoDomains(raw: string | undefined): string[] {
  const domains = (raw || '')
    .split(',')
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
  const invalid = domains.filter((d) => !DOMAIN_PATTERN.test(d));
  if (invalid.length > 0) {
    throw new Error(
      `DEMO_EMAIL_DOMAINS must list domains only (e.g. "gmail.com"), not addresses. Invalid: ${invalid.join(', ')}`
    );
  }
  return Array.from(new Set(domains));
}

async function main(): Promise<void> {
  const domains = parseDemoDomains(process.env.DEMO_EMAIL_DOMAINS);
  const companyName = (process.env.DEMO_COMPANY_NAME || 'EcoCommute Demo').trim();

  const pool = new Pool({
    connectionString: process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/corporate_shuttle',
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
    database: process.env.DB_NAME || 'corporate_shuttle',
  });

  try {
    const existing = await pool.query('SELECT id FROM core.companies WHERE name = $1 ORDER BY id LIMIT 1', [
      companyName,
    ]);
    let companyId: number;
    if (existing.rows.length > 0) {
      companyId = existing.rows[0].id;
      await pool.query('UPDATE core.companies SET email_domains = $1 WHERE id = $2', [domains, companyId]);
    } else {
      const inserted = await pool.query(
        'INSERT INTO core.companies (name, email_domains) VALUES ($1, $2) RETURNING id',
        [companyName, domains]
      );
      companyId = inserted.rows[0].id;
    }
    console.log(
      `✅ ${companyName} (company id ${companyId}) email domains: ${domains.length ? domains.join(', ') : '(none)'}`
    );
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`❌ Failed to seed demo email domains: ${err.message}`);
    process.exit(1);
  });
}
