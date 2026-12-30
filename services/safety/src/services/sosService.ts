import { PoolClient } from 'pg';
import { transaction } from '../db/transaction';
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

type Report = Pick<SosEvent, 'userId' | 'tripId' | 'companyId' | 'lat' | 'lng' | 'trigger' | 'note'>;
const columns = `id::float8, trip_id::float8 AS "tripId", user_id::float8 AS "userId",
 company_id::float8 AS "companyId", trigger, status, ST_Y(geom) lat, ST_X(geom) lng,
 created_at AS "createdAt", resolved_at AS "resolvedAt", resolved_by::float8 AS "resolvedBy",
 coalesce(resolution_note,note) note`;

export class SosService {
  // Serialize on the reporting user for manual reports and the trip for automatic ones.
  // This also works on upgrades where historical duplicate rows already exist.
  async record(client: PoolClient, report: Report) {
    const { tripId, userId, companyId, trigger, lng, lat, note } = report;
    const automatic = trigger === 'auto_anomaly';
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [automatic ? -Number(tripId) : userId]);
    const existing = await client.query<SosEvent>(
      `SELECT ${columns} FROM safety.sos_events
      WHERE trip_id IS NOT DISTINCT FROM $1::bigint AND trigger=$2
      AND ($2='auto_anomaly' OR user_id=$3) AND status IN ('open','acknowledged')
      AND company_id IS NOT DISTINCT FROM $4::bigint ORDER BY id DESC LIMIT 1 FOR UPDATE`,
      [tripId, trigger, userId, companyId]
    );
    if (existing.rows.length) return { event: existing.rows[0], created: false };
    const result = await client.query<SosEvent>(
      `INSERT INTO safety.sos_events
      (trip_id,user_id,company_id,trigger,geom,note) VALUES ($1,$2,$3,$4,
      ST_SetSRID(ST_MakePoint($5::float8,$6::float8),4326),$7) RETURNING ${columns}`,
      [tripId, userId, companyId, trigger, lng, lat, note || 'Manual emergency assistance request']
    );
    return { event: result.rows[0], created: true };
  }

  async triggerSos(report: Report) {
    const { event, created } = await transaction((client) => this.record(client, report));
    if (created) this.publish(event);
    return event;
  }

  publish(event: SosEvent) {
    const { tripId, companyId, id: eventId, userId, trigger, lat, lng, status } = event;
    const type = status === 'open' ? 'sos' : 'sos_' + status;
    const payload = {
      v: 1,
      type,
      eventId,
      tripId,
      userId,
      trigger,
      lat,
      lng,
      status,
      timestamp: new Date().toISOString(),
    };
    if (tripId) roomManager.broadcastToRoom('trip:' + tripId, payload);
    if (companyId)
      roomManager.broadcastToRoom('company-admins:' + companyId, {
        ...payload,
        type: status === 'open' ? 'sos_admin_alert' : type,
      });
    if (status === 'open')
      void this.notify(event).catch(() => console.error('Emergency email failed for incident', eventId));
  }

  private async notify({ userId, id, tripId, lat, lng }: SosEvent) {
    const result = await pool.query(
      `SELECT COALESCE(NULLIF(sp.emergency_contact_email,''),
        NULLIF(u.preferences_json->>'emergencyContactEmail',''),
        CASE WHEN (u.preferences_json->>'emergencyContact') LIKE '%@%'
          THEN u.preferences_json->>'emergencyContact' END) AS emergency_contact_email
       FROM core.users u LEFT JOIN safety.safety_preferences sp ON sp.user_id=u.id WHERE u.id=$1`,
      [userId]
    );
    const to = result.rows[0]?.emergency_contact_email;
    if (to && mailerService.mode !== 'console')
      await mailerService.sendMail({
        to,
        subject: 'EcoCommute emergency SOS #' + id,
        text: `Your contact raised an SOS. Trip ${tripId ?? 'unspecified'}. Coordinates ${lat ?? 'unknown'}, ${lng ?? 'unknown'}.`,
      });
  }

  async changeStatus(id: number, actor: SosActor, note?: string) {
    const admin = actor.role === 'admin';
    if (admin ? !actor.companyId : !note) return 'FORBIDDEN' as const;
    const result = await pool.query<SosEvent>(
      `UPDATE safety.sos_events SET ${
        note
          ? "status='resolved',resolved_at=now(),resolved_by=$2,resolution_note=$5"
          : "status='acknowledged',acknowledged_at=now(),acknowledged_by=$2"
      }
      WHERE id=$1 AND (CASE WHEN $3::boolean THEN company_id=$4 ELSE user_id=$2 END)
      AND status IN (${note ? "'open','acknowledged'" : "'open'"}) RETURNING ${columns}`,
      [id, actor.id, admin, actor.companyId, ...(note ? [note] : [])]
    );
    const event = result.rows[0];
    if (!event) return 'FORBIDDEN' as const;
    this.publish(event);
    return event;
  }

  async getActiveEvents(companyId?: number, userId?: number) {
    return (
      await pool.query<SosEvent>(
        `SELECT ${columns} FROM safety.sos_events
      WHERE status IN ('open','acknowledged') AND (company_id=$1 OR user_id=$2) ORDER BY created_at DESC`,
        [companyId, userId]
      )
    ).rows;
  }
}
export const sosService = new SosService();
