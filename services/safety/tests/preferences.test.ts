import request from 'supertest';
import { app } from '../src/server';
import { pool } from '../src/db/pool';
import { USERS, tokenFor } from './helpers';

/**
 * GET/PUT /safety/preferences: women-only flag, the SOS emergency contact and opt-in trip sharing, as used by the web
 * Settings card and the mobile Safety screen. Each test user's existing preference row (seeded or
 * not) is restored afterwards.
 */
describe('Safety preferences: emergency contact and women-only flag', () => {
  const female = USERS.femaleRider; // gender 'female' in docker/seed.sql
  const male = USERS.outsider; // gender 'male'
  let snapshot: any[] = [];

  beforeAll(async () => {
    const res = await pool.query(`SELECT * FROM safety.safety_preferences WHERE user_id = ANY($1::bigint[])`, [
      [female.id, male.id],
    ]);
    snapshot = res.rows;
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM safety.safety_preferences WHERE user_id = ANY($1::bigint[])`, [[female.id, male.id]]);
    for (const r of snapshot) {
      await pool.query(
        `INSERT INTO safety.safety_preferences
           (user_id, women_only, emergency_contact_name, emergency_contact_phone, emergency_contact_email,
            share_trips_with_contact, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [r.user_id, r.women_only, r.emergency_contact_name, r.emergency_contact_phone, r.emergency_contact_email,
          r.share_trips_with_contact, r.updated_at]
      );
    }
    await pool.end();
  });

  const put = (u: typeof female, body: object) =>
    request(app).put('/safety/preferences').set('Authorization', `Bearer ${tokenFor(u)}`).send(body);
  const get = (u: typeof female) => request(app).get('/safety/preferences').set('Authorization', `Bearer ${tokenFor(u)}`);

  it('requires authentication', async () => {
    expect((await request(app).get('/safety/preferences')).status).toBe(401);
    expect((await request(app).put('/safety/preferences').send({ womenOnly: false })).status).toBe(401);
  });

  it('saves an emergency contact, normalising the email, and returns it on GET', async () => {
    const res = await put(female, {
      womenOnly: false,
      emergencyContactName: 'Nimal Perera',
      emergencyContactPhone: '+94 77 123 4567',
      emergencyContactEmail: 'Nimal.Perera@Example.org',
    });
    expect(res.status).toBe(200);
    expect(res.body.emergencyContactEmail).toBe('nimal.perera@example.org');

    const read = await get(female);
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({
      emergencyContactName: 'Nimal Perera',
      emergencyContactPhone: '+94 77 123 4567',
      emergencyContactEmail: 'nimal.perera@example.org',
      womenOnlyEligible: true,
    });
  });

  it('keeps the women-only flag when the contact is edited with it sent back unchanged (mobile flow)', async () => {
    expect((await put(female, { womenOnly: true, emergencyContactEmail: 'first@example.org' })).status).toBe(200);
    const res = await put(female, { womenOnly: true, emergencyContactName: 'Second', emergencyContactEmail: 'second@example.org' });
    expect(res.status).toBe(200);
    expect(res.body.womenOnly).toBe(true);
    expect(res.body.emergencyContactEmail).toBe('second@example.org');
  });

  it('clears the contact when null fields are sent', async () => {
    const res = await put(female, {
      womenOnly: false,
      emergencyContactName: null,
      emergencyContactPhone: null,
      emergencyContactEmail: null,
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ emergencyContactName: null, emergencyContactPhone: null, emergencyContactEmail: null });
  });

  it('rejects an invalid phone number or email with 400', async () => {
    const badPhone = await put(female, { womenOnly: false, emergencyContactPhone: '12ab' });
    expect(badPhone.status).toBe(400);
    expect(badPhone.body.error).toBe('INVALID_PREFERENCES');
    const badEmail = await put(female, { womenOnly: false, emergencyContactEmail: 'not-an-email' });
    expect(badEmail.status).toBe(400);
  });

  it('refuses women-only matching for a user who is not eligible (403)', async () => {
    const res = await put(male, { womenOnly: true, emergencyContactEmail: 'contact@example.org' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('NOT_ELIGIBLE');
    expect((await get(male)).body.womenOnlyEligible).toBe(false);
  });

  it('lets an ineligible user save an emergency contact with women-only off', async () => {
    const res = await put(male, { womenOnly: false, emergencyContactEmail: 'contact@example.org' });
    expect(res.status).toBe(200);
    expect(res.body.emergencyContactEmail).toBe('contact@example.org');
  });

  it('trip sharing is off by default and needs a contact email to turn on', async () => {
    expect((await get(male)).body.shareTripsWithContact).toBe(false);
    const res = await put(male, { womenOnly: false, emergencyContactEmail: null, shareTripsWithContact: true });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('CONTACT_EMAIL_REQUIRED');
  });

  it('turns trip sharing on, keeps it when a client omits the flag, and turns it off', async () => {
    const on = await put(male, { womenOnly: false, emergencyContactEmail: 'contact@example.org', shareTripsWithContact: true });
    expect(on.status).toBe(200);
    expect(on.body.shareTripsWithContact).toBe(true);

    // Older clients (or the web card before this field existed) do not send the flag.
    const kept = await put(male, { womenOnly: false, emergencyContactName: 'Renamed', emergencyContactEmail: 'contact@example.org' });
    expect(kept.body.shareTripsWithContact).toBe(true);
    expect((await get(male)).body.shareTripsWithContact).toBe(true);

    const off = await put(male, { womenOnly: false, emergencyContactEmail: 'contact@example.org', shareTripsWithContact: false });
    expect(off.body.shareTripsWithContact).toBe(false);
  });
});
