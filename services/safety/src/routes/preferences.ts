import { Router } from 'express';
import { z } from 'zod';
import { secure } from './access';
import { transaction } from '../db/transaction';

export const preferencesRouter = Router();
const input = z.object({ womenOnly: z.boolean() }).strict();
for (const method of ['get', 'put'] as const) {
  preferencesRouter[method](
    '/preferences',
    ...secure(async (req, res) => {
      const update = method === 'put' ? input.safeParse(req.body) : null;
      if (update && !update.success) return res.status(400).json({ error: 'INVALID_PREFERENCE' });
      const id = res.locals.user.id;
      const result = await transaction(async (db) => {
        // Confirmation takes the same user locks before checking current preferences.
        const {
          rows: [user],
        } = await db.query(
          `SELECT coalesce(lower(trim(gender))='female',false) eligible
       FROM core.users WHERE id=$1 AND corporate_verified FOR UPDATE`,
          [id]
        );
        if (!user || (update?.data.womenOnly && !user.eligible)) return null;
        if (update)
          await db.query(
            `INSERT INTO safety.safety_preferences(user_id,women_only) VALUES($1,$2)
       ON CONFLICT(user_id) DO UPDATE SET women_only=excluded.women_only,updated_at=now()`,
            [id, update.data.womenOnly]
          );
        const { rows } = await db.query('SELECT women_only FROM safety.safety_preferences WHERE user_id=$1', [
          id,
        ]);
        return { womenOnly: rows[0]?.women_only ?? false, eligible: user.eligible };
      });
      if (!result)
        return res.status(403).json({ error: 'INELIGIBLE', message: 'Check your verified account details.' });
      res.json(result);
    })
  );
}
