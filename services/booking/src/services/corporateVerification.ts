import { pool } from '../db/pool';

/**
 * Module 4 contract: a user has verified their corporate email when safety-service's OTP confirm
 * has set core.users.corporate_verified. Read from the database, never from the JWT claim, so a
 * token minted before verification cannot bypass (or wrongly block) the check.
 */
export async function isCorporateVerified(userId: number): Promise<boolean> {
  const result = await pool.query('SELECT corporate_verified FROM core.users WHERE id = $1', [userId]);
  return result.rows[0]?.corporate_verified === true;
}
