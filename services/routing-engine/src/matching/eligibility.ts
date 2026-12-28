import { pool } from '../graph/db.js';
import type { PoolClient } from 'pg';

export class EligibilityError extends Error {}
export async function profiles(ids: string[], client?: PoolClient) {
  const users = [...new Set(ids.filter((id) => Number.isSafeInteger(Number(id)) && Number(id) > 0))];
  // Lock in a fixed order. Read preferences in a second statement after any pending save commits.
  if (client)
    await client.query('SELECT id FROM core.users WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE', [
      users,
    ]);
  const { rows } = await (client ?? pool).query<{
    id: string;
    company: string;
    eligible: boolean;
    restricted: boolean;
  }>(
    `
   SELECT u.id::text,u.company_id::text company,coalesce(lower(trim(u.gender))='female',false) eligible,
   coalesce(p.women_only,false) restricted FROM core.users u LEFT JOIN safety.safety_preferences p ON p.user_id=u.id
   WHERE u.id=ANY($1::bigint[]) AND u.corporate_verified AND u.company_id IS NOT NULL`,
    [users]
  );
  return new Map(rows.map((row) => [row.id, row]));
}

export async function resolvePreference(id: string, ride: boolean) {
  const user = (await profiles([id])).get(id);
  if (!user || ((ride || user.restricted) && !user.eligible)) throw new EligibilityError();
  return ride || user.restricted;
}
