import { pool } from '../db/pool';
import { roomManager } from '../websocket/rooms';
import { mailerService } from './mailer';
import { SosStatus, SosTrigger } from '../types';

export interface SosEvent {
  id: number;
  tripId?: number | null;
  userId: number;
  companyId?: number | null;
  trigger: SosTrigger;
  lat?: number;
  lng?: number;
  status: SosStatus;
  createdAt: Date;
  resolvedAt?: Date | null;
  resolvedBy?: number | null;
  note?: string | null;
}

export interface SosActor {
  id: number;
  role: string;
  companyId?: number | null;
}

// In-memory fallback for offline test environments
export const inMemorySosEvents: SosEvent[] = [];

export class SosService {
  public async triggerSos(params: {
    tripId?: number | null;
    userId: number;
    trigger: SosTrigger;
    lat?: number;
    lng?: number;
    companyId?: number | null;
    note?: string;
  }): Promise<SosEvent> {
    const { tripId, userId, trigger, lat, lng, companyId, note } = params;
    const hasCoords =
      lat !== undefined && lng !== undefined && Number.isFinite(lat) && Number.isFinite(lng);

    // 1. Check DB (or in-memory) for existing open event to maintain idempotency
    try {
      const existingDb = await pool.query(
        `SELECT id, trip_id, user_id, trigger, status, created_at, note
         FROM safety.sos_events
         WHERE user_id = $1 AND status = 'open'
           AND (($2::bigint IS NULL AND trip_id IS NULL) OR trip_id = $2::bigint)
         ORDER BY created_at DESC LIMIT 1`,
        [userId, tripId ?? null]
      );
      if (existingDb.rows.length > 0) {
        const r = existingDb.rows[0];
        return {
          id: Number(r.id),
          tripId: r.trip_id ? Number(r.trip_id) : null,
          userId: Number(r.user_id),
          companyId: companyId ?? null,
          trigger: r.trigger,
          lat,
          lng,
          status: r.status,
          createdAt: r.created_at,
          note: r.note,
        };
      }
    } catch {
      const existingMem = inMemorySosEvents.find(
        (e) => (e.tripId ?? null) === (tripId ?? null) && e.userId === userId && e.status === 'open'
      );
      if (existingMem) {
        return existingMem;
      }
    }

    const defaultNote =
      note ||
      (trigger === 'manual'
        ? 'Manual SOS triggered by passenger/driver'
        : 'Automatic SOS triggered by severe deviation');

    let event: SosEvent = {
      id: Date.now(),
      tripId: tripId ?? null,
      userId,
      companyId: companyId ?? null,
      trigger,
      lat,
      lng,
      status: 'open',
      createdAt: new Date(),
      note: defaultNote,
    };

    try {
      const insertRes = await pool.query(
        `INSERT INTO safety.sos_events (trip_id, user_id, trigger, geom, note)
         VALUES (
           $1,
           $2,
           $3,
           CASE
             WHEN $4::double precision IS NOT NULL AND $5::double precision IS NOT NULL
             THEN ST_SetSRID(ST_MakePoint($4, $5), 4326)
             ELSE NULL
           END,
           $6
         )
         RETURNING id, trip_id, user_id, trigger, status, created_at, note`,
        [
          tripId ?? null,
          userId,
          trigger,
          hasCoords ? lng! : null,
          hasCoords ? lat! : null,
          defaultNote,
        ]
      );
      if (insertRes.rows.length > 0) {
        const row = insertRes.rows[0];
        event = {
          id: Number(row.id),
          tripId: row.trip_id ? Number(row.trip_id) : null,
          userId: Number(row.user_id),
          companyId: companyId ?? null,
          trigger: row.trigger,
          lat,
          lng,
          status: row.status,
          createdAt: row.created_at,
          note: row.note,
        };
      }
    } catch {
      inMemorySosEvents.push(event);
    }

    // 2. Fan out via WebSocket to trip room
    if (tripId) {
      roomManager.broadcastToRoom(`trip:${tripId}`, {
        v: 1,
        type: 'sos',
        eventId: event.id,
        tripId,
        userId,
        trigger,
        lat,
        lng,
        status: 'open',
        timestamp: event.createdAt.toISOString(),
      });
    }

    // 3. Fan out to company safety admins
    if (companyId) {
      roomManager.broadcastToRoom(`company-admins:${companyId}`, {
        v: 1,
        type: 'sos_admin_alert',
        eventId: event.id,
        tripId,
        userId,
        trigger,
        lat,
        lng,
        status: 'open',
        timestamp: event.createdAt.toISOString(),
      });
    }

    // 4. Dispatch alert to emergency contacts (check safety.safety_preferences + core.users.preferences_json)
    try {
      const prefRes = await pool.query(
        `SELECT
           COALESCE(
             NULLIF(sp.emergency_contact_email, ''),
             NULLIF(u.preferences_json->>'emergencyContactEmail', ''),
             CASE
               WHEN (u.preferences_json->>'emergencyContact') LIKE '%@%'
               THEN u.preferences_json->>'emergencyContact'
               ELSE NULL
             END
           ) AS contact_email,
           COALESCE(
             NULLIF(sp.emergency_contact_name, ''),
             NULLIF(u.preferences_json->>'emergencyContactName', ''),
             u.full_name
           ) AS contact_name
         FROM core.users u
         LEFT JOIN safety.safety_preferences sp ON sp.user_id = u.id
         WHERE u.id = $1`,
        [userId]
      );
      if (prefRes.rows.length > 0 && prefRes.rows[0].contact_email) {
        await mailerService.sendMail({
          to: prefRes.rows[0].contact_email,
          subject: 'EMERGENCY: SOS Alert Triggered on EcoCommute',
          text: `An emergency SOS alert was activated for ${prefRes.rows[0].contact_name || 'your contact'} on trip #${tripId ?? 'N/A'}. Current coordinates: lat=${lat ?? 'N/A'}, lng=${lng ?? 'N/A'}. Safety coordinators have been notified.`,
        });
      }
    } catch {
      // Non-fatal if safety_preferences or SMTP unavailable
    }

    return event;
  }

  public async acknowledgeSos(eventId: number, actor: SosActor): Promise<SosEvent | 'FORBIDDEN' | null> {
    if (actor.role !== 'admin') {
      return 'FORBIDDEN';
    }
    try {
      const lookup = await pool.query(
        `SELECT se.id, u.company_id
         FROM safety.sos_events se
         JOIN core.users u ON u.id = se.user_id
         WHERE se.id = $1`,
        [eventId]
      );
      if (lookup.rows.length === 0) return null;
      const targetCompanyId = lookup.rows[0].company_id ? Number(lookup.rows[0].company_id) : null;
      if (actor.companyId && targetCompanyId && Number(actor.companyId) !== targetCompanyId) {
        return 'FORBIDDEN';
      }

      const res = await pool.query(
        `UPDATE safety.sos_events 
         SET status = 'acknowledged' 
         WHERE id = $1 
         RETURNING id, trip_id, user_id, trigger, status, created_at, note`,
        [eventId]
      );
      if (res.rows.length > 0) {
        const row = res.rows[0];
        return {
          id: Number(row.id),
          tripId: row.trip_id ? Number(row.trip_id) : null,
          userId: Number(row.user_id),
          companyId: targetCompanyId,
          trigger: row.trigger,
          status: row.status,
          createdAt: row.created_at,
          note: row.note,
        };
      }
    } catch {
      const mem = inMemorySosEvents.find((e) => e.id === eventId);
      if (!mem) return null;
      if (actor.companyId && mem.companyId && Number(actor.companyId) !== Number(mem.companyId)) {
        return 'FORBIDDEN';
      }
      mem.status = 'acknowledged';
      return mem;
    }
    return null;
  }

  public async resolveSos(
    eventId: number,
    actor: SosActor,
    note: string
  ): Promise<SosEvent | 'FORBIDDEN' | null> {
    try {
      const lookup = await pool.query(
        `SELECT se.id, se.user_id, u.company_id
         FROM safety.sos_events se
         JOIN core.users u ON u.id = se.user_id
         WHERE se.id = $1`,
        [eventId]
      );
      if (lookup.rows.length === 0) return null;
      const targetUserId = Number(lookup.rows[0].user_id);
      const targetCompanyId = lookup.rows[0].company_id ? Number(lookup.rows[0].company_id) : null;

      if (actor.role === 'admin') {
        if (actor.companyId && targetCompanyId && Number(actor.companyId) !== targetCompanyId) {
          return 'FORBIDDEN';
        }
      } else if (Number(actor.id) !== targetUserId) {
        return 'FORBIDDEN';
      }

      const res = await pool.query(
        `UPDATE safety.sos_events 
         SET status = 'resolved', resolved_at = now(), resolved_by = $2, note = $3 
         WHERE id = $1 
         RETURNING id, trip_id, user_id, trigger, status, created_at, resolved_at, resolved_by, note`,
        [eventId, actor.id, note]
      );
      if (res.rows.length > 0) {
        const row = res.rows[0];
        return {
          id: Number(row.id),
          tripId: row.trip_id ? Number(row.trip_id) : null,
          userId: Number(row.user_id),
          companyId: targetCompanyId,
          trigger: row.trigger,
          status: row.status,
          createdAt: row.created_at,
          resolvedAt: row.resolved_at,
          resolvedBy: row.resolved_by ? Number(row.resolved_by) : null,
          note: row.note,
        };
      }
    } catch {
      const mem = inMemorySosEvents.find((e) => e.id === eventId);
      if (!mem) return null;
      if (actor.role === 'admin') {
        if (actor.companyId && mem.companyId && Number(actor.companyId) !== Number(mem.companyId)) {
          return 'FORBIDDEN';
        }
      } else if (Number(actor.id) !== Number(mem.userId)) {
        return 'FORBIDDEN';
      }
      mem.status = 'resolved';
      mem.resolvedAt = new Date();
      mem.resolvedBy = actor.id;
      mem.note = note;
      return mem;
    }
    return null;
  }

  public async getActiveEvents(companyId?: number, userId?: number): Promise<SosEvent[]> {
    try {
      const res = await pool.query(
        `SELECT se.id, se.trip_id, se.user_id, u.company_id, se.trigger, se.status, se.created_at, se.note
         FROM safety.sos_events se
         JOIN core.users u ON u.id = se.user_id
         WHERE se.status IN ('open', 'acknowledged')
           AND ($1::bigint IS NULL OR u.company_id = $1::bigint)
           AND ($2::bigint IS NULL OR se.user_id = $2::bigint)
         ORDER BY se.created_at DESC`,
        [companyId ?? null, userId ?? null]
      );
      return res.rows.map((row) => ({
        id: Number(row.id),
        tripId: row.trip_id ? Number(row.trip_id) : null,
        userId: Number(row.user_id),
        companyId: row.company_id ? Number(row.company_id) : null,
        trigger: row.trigger,
        status: row.status,
        createdAt: row.created_at,
        note: row.note,
      }));
    } catch {
      return inMemorySosEvents.filter((e) => {
        if (e.status !== 'open' && e.status !== 'acknowledged') return false;
        if (companyId !== undefined && e.companyId !== undefined && e.companyId !== null && Number(e.companyId) !== Number(companyId)) {
          return false;
        }
        if (userId !== undefined && Number(e.userId) !== Number(userId)) {
          return false;
        }
        return true;
      });
    }
  }
}

export const sosService = new SosService();
