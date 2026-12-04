import { pool } from '../db/pool';
import { roomManager } from '../websocket/rooms';
import { mailerService } from './mailer';
import { SosStatus, SosTrigger } from '../types';

export interface SosEvent {
  id: number;
  tripId: number | null;
  userId: number;
  userName?: string;
  trigger: SosTrigger;
  lat: number | null;
  lng: number | null;
  status: SosStatus;
  createdAt: string;
  resolvedAt?: string | null;
  resolvedBy?: number | null;
  note: string | null;
}

const SELECT_EVENT = `
  SELECT s.id, s.trip_id, s.user_id, u.full_name AS user_name, s.trigger, s.status, s.created_at,
         s.resolved_at, s.resolved_by, s.note,
         ST_Y(s.geom) AS lat, ST_X(s.geom) AS lng
  FROM safety.sos_events s
  JOIN core.users u ON u.id = s.user_id`;

function mapEvent(row: any): SosEvent {
  return {
    id: Number(row.id),
    tripId: row.trip_id === null ? null : Number(row.trip_id),
    userId: Number(row.user_id),
    userName: row.user_name,
    trigger: row.trigger,
    lat: row.lat === null ? null : Number(row.lat),
    lng: row.lng === null ? null : Number(row.lng),
    status: row.status,
    createdAt: new Date(row.created_at).toISOString(),
    resolvedAt: row.resolved_at ? new Date(row.resolved_at).toISOString() : null,
    resolvedBy: row.resolved_by === null ? null : Number(row.resolved_by),
    note: row.note,
  };
}

async function fetchEvent(id: number): Promise<SosEvent | null> {
  const res = await pool.query(`${SELECT_EVENT} WHERE s.id = $1`, [id]);
  return res.rows.length ? mapEvent(res.rows[0]) : null;
}

export class SosService {
  /**
   * Opens an SOS event, or returns the user's already-open event on the same trip
   * (idempotent: a double-tap or a manual SOS during an auto-SOS does not create duplicates).
   * Fans out to the trip room and company admins, and emails the user's emergency contact.
   */
  public async triggerSos(params: {
    tripId: number | null;
    userId: number;
    companyId: number;
    trigger: SosTrigger;
    lat?: number;
    lng?: number;
    note?: string;
  }): Promise<{ event: SosEvent; created: boolean }> {
    const { tripId, userId, companyId, trigger, lat, lng } = params;
    const hasPoint = typeof lat === 'number' && typeof lng === 'number';
    const note =
      params.note ||
      (trigger === 'manual' ? 'Manual SOS raised by trip participant' : 'Automatic SOS: severe sustained route deviation');

    // Trip-bound SOS: the partial unique index makes this race-free. Trip-less SOS: dedupe in SQL.
    const insert = await pool.query(
      `INSERT INTO safety.sos_events (trip_id, user_id, trigger, geom, note)
       SELECT $1, $2, $3,
              CASE WHEN $4::float8 IS NULL THEN NULL ELSE ST_SetSRID(ST_MakePoint($4::float8, $5::float8), 4326) END,
              $6
       WHERE $1::bigint IS NOT NULL OR NOT EXISTS (
         SELECT 1 FROM safety.sos_events WHERE user_id = $2 AND trip_id IS NULL AND status = 'open')
       ON CONFLICT (user_id, trip_id) WHERE status = 'open' AND trip_id IS NOT NULL DO NOTHING
       RETURNING id`,
      [tripId, userId, trigger, hasPoint ? lng : null, hasPoint ? lat : null, note]
    );

    if (insert.rows.length === 0) {
      const existing = await pool.query(
        `${SELECT_EVENT} WHERE s.user_id = $1 AND s.trip_id IS NOT DISTINCT FROM $2::bigint AND s.status = 'open'
         ORDER BY s.created_at DESC LIMIT 1`,
        [userId, tripId]
      );
      return { event: mapEvent(existing.rows[0]), created: false };
    }

    const event = (await fetchEvent(Number(insert.rows[0].id)))!;

    const payload = { v: 1, type: 'sos', eventId: event.id, tripId, userId, userName: event.userName, trigger,
      lat: event.lat, lng: event.lng, status: event.status, note: event.note, timestamp: event.createdAt };
    if (tripId) roomManager.broadcastToRoom(`trip:${tripId}`, payload);
    roomManager.broadcastToRoom(`company-admins:${companyId}`, { ...payload, type: 'sos_admin_alert' });

    await this.notifyEmergencyContact(event);
    return { event, created: true };
  }

  private async notifyEmergencyContact(event: SosEvent): Promise<void> {
    try {
      const pref = await pool.query(
        `SELECT emergency_contact_email, emergency_contact_name
         FROM safety.safety_preferences WHERE user_id = $1 AND emergency_contact_email IS NOT NULL`,
        [event.userId]
      );
      if (!pref.rows.length) return;
      const where =
        event.lat !== null ? `Last known position: https://www.openstreetmap.org/?mlat=${event.lat}&mlon=${event.lng}#map=17/${event.lat}/${event.lng}` : 'No GPS position was available.';
      await mailerService.sendMail({
        to: pref.rows[0].emergency_contact_email,
        subject: `EMERGENCY: ${event.userName} raised an SOS on EcoCommute`,
        text:
          `Hello ${pref.rows[0].emergency_contact_name || ''},\n\n` +
          `${event.userName} triggered an emergency SOS${event.tripId ? ` on trip #${event.tripId}` : ''} at ${event.createdAt}.\n` +
          `${where}\n\nTheir company's safety coordinators have been alerted.`,
      });
    } catch (err: any) {
      // Contact notification must never block the SOS itself; failures are logged for follow-up.
      console.error(`[SosService] Emergency contact notification failed for SOS #${event.id}:`, err.message);
    }
  }

  /** Admin transition: open -> acknowledged. Scoped to the admin's company. */
  public async acknowledgeSos(eventId: number, companyId: number): Promise<SosEvent | null> {
    const res = await pool.query(
      `UPDATE safety.sos_events s SET status = 'acknowledged'
       FROM core.users u
       WHERE s.id = $1 AND u.id = s.user_id AND u.company_id = $2 AND s.status = 'open'
       RETURNING s.id`,
      [eventId, companyId]
    );
    if (!res.rows.length) return null;
    const event = await fetchEvent(eventId);
    this.broadcastStatus(event!, companyId);
    return event;
  }

  /** Admin transition: open|acknowledged -> resolved, with incident note. */
  public async resolveSos(eventId: number, adminUserId: number, companyId: number, note: string): Promise<SosEvent | null> {
    const res = await pool.query(
      `UPDATE safety.sos_events s
       SET status = 'resolved', resolved_at = now(), resolved_by = $3,
           note = COALESCE(s.note || E'\\n', '') || 'Resolution: ' || $4
       FROM core.users u
       WHERE s.id = $1 AND u.id = s.user_id AND u.company_id = $2 AND s.status <> 'resolved'
       RETURNING s.id`,
      [eventId, companyId, adminUserId, note]
    );
    if (!res.rows.length) return null;
    const event = await fetchEvent(eventId);
    this.broadcastStatus(event!, companyId);
    return event;
  }

  private broadcastStatus(event: SosEvent, companyId: number) {
    const payload = { v: 1, type: 'sos_status', eventId: event.id, tripId: event.tripId, status: event.status,
      resolvedAt: event.resolvedAt, timestamp: new Date().toISOString() };
    if (event.tripId) roomManager.broadcastToRoom(`trip:${event.tripId}`, payload);
    roomManager.broadcastToRoom(`company-admins:${companyId}`, payload);
  }

  public async getActiveEvents(companyId: number): Promise<SosEvent[]> {
    const res = await pool.query(
      `${SELECT_EVENT} WHERE u.company_id = $1 AND s.status IN ('open', 'acknowledged') ORDER BY s.created_at DESC`,
      [companyId]
    );
    return res.rows.map(mapEvent);
  }

  public async getMyOpenEvents(userId: number): Promise<SosEvent[]> {
    const res = await pool.query(
      `${SELECT_EVENT} WHERE s.user_id = $1 AND s.status IN ('open', 'acknowledged') ORDER BY s.created_at DESC`,
      [userId]
    );
    return res.rows.map(mapEvent);
  }
}

export const sosService = new SosService();
