#!/usr/bin/env python3
"""
Module 5: Idempotent Incremental ETL Pipeline
Extracts completed trips from operational tables (core.trips, booking.shuttle_trips,
booking.bookings, wallet.ledger_entries), transforms them into analytical fact records,
logs data-quality issues, and upserts into analytics.fact_trips.
After committing, refreshes materialized views outside the explicit transaction block.
"""

import os
import sys
import json
import logging
import datetime
from typing import Dict, Any, List, Tuple

try:
    import psycopg2
    from psycopg2.extras import execute_values
except ImportError:
    psycopg2 = None

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] (ETL-Pipeline) %(message)s",
)
logger = logging.getLogger("ETL-Pipeline")

BASELINE_CO2_KG_PER_KM = 0.171

ALLOWED_MVS = frozenset(
    {
        "analytics.mv_trips_by_department_day",
        "analytics.mv_occupancy_by_route_day",
        "analytics.mv_fuel_reimbursed_month",
        "analytics.mv_co2_by_company_month",
        "analytics.mv_zone_flow_hour",
    }
)


def get_db_connection():
    """Open a PostgreSQL connection using DATABASE_URL or explicit DB_* env vars."""
    if not psycopg2:
        raise RuntimeError(
            "psycopg2 is required to run the ETL pipeline. Install via pip install psycopg2-binary."
        )

    database_url = os.getenv("DATABASE_URL")
    if database_url:
        return psycopg2.connect(database_url)

    db_password = os.getenv("DB_PASSWORD")
    if not db_password:
        raise RuntimeError(
            "Missing database credentials: set DATABASE_URL or DB_PASSWORD in the environment."
        )

    return psycopg2.connect(
        host=os.getenv("DB_HOST", "localhost"),
        port=int(os.getenv("DB_PORT", "5432")),
        user=os.getenv("DB_USER", "postgres"),
        password=db_password,
        dbname=os.getenv("DB_NAME", "corporate_shuttle"),
    )


def run_etl_pipeline() -> Dict[str, Any]:
    """Run one incremental ETL cycle from core/booking/wallet tables to analytics.fact_trips."""
    logger.info("Starting scheduled ETL sync cycle...")
    conn = get_db_connection()
    stats = {"extracted": 0, "upserted": 0, "issues": 0, "errors": 0}

    try:
        with conn.cursor() as cur:
            # 1. Retrieve watermark
            cur.execute(
                """
                SELECT last_loaded_at
                FROM analytics.etl_watermarks
                WHERE source = 'core_trips'
                """
            )
            row = cur.fetchone()
            last_watermark = (
                row[0]
                if row
                else datetime.datetime(1970, 1, 1, tzinfo=datetime.timezone.utc)
            )
            logger.info(f"Watermark checkpoint for 'core_trips': {last_watermark}")

            # 2. Extract completed trips since watermark using operational joins
            query = """
                SELECT
                    t.id AS trip_id,
                    t.company_id,
                    t.kind,
                    COALESCE(t.started_at, t.planned_start, t.created_at) AS started_at,
                    COALESCE(t.ended_at, t.created_at) AS ended_at,
                    COALESCE(t.ended_at, t.created_at) AS watermark_ts,
                    COALESCE(sh.distance_km, 0.0)::REAL AS distance_km,
                    COALESCE(sh.capacity, GREATEST(1, COALESCE(tp.participant_count, 1)))::INT AS seats_offered,
                    GREATEST(
                        1,
                        COALESCE(sh.booked_seats, tp.participant_count, 1)
                    )::INT AS seats_used,
                    COALESCE(wl.fuel_reimbursed_minor, 0)::BIGINT AS fuel_reimbursed_minor
                FROM core.trips t
                LEFT JOIN (
                    SELECT trip_id, COUNT(*)::INT AS participant_count
                    FROM core.trip_participants
                    GROUP BY trip_id
                ) tp ON tp.trip_id = t.id
                LEFT JOIN LATERAL (
                    SELECT
                        sr.distance_m / 1000.0 AS distance_km,
                        v.capacity,
                        (
                            SELECT COALESCE(SUM(b.party_size), 0)::INT
                            FROM booking.bookings b
                            WHERE b.trip_id = st.id
                              AND b.status IN ('confirmed', 'boarded')
                        ) AS booked_seats
                    FROM booking.shuttle_trips st
                    JOIN booking.shuttle_routes sr ON sr.id = st.route_id
                    JOIN booking.vehicles v ON v.id = st.vehicle_id
                    WHERE t.kind = 'shuttle'
                      AND sr.company_id = t.company_id
                      AND (
                          st.id = t.id
                          OR ABS(
                              EXTRACT(
                                  EPOCH FROM (
                                      st.depart_at - COALESCE(t.planned_start, t.started_at, t.created_at)
                                  )
                              )
                          ) <= 900
                      )
                    ORDER BY (st.id = t.id) DESC
                    LIMIT 1
                ) sh ON true
                LEFT JOIN (
                    SELECT
                        trip_id,
                        COALESCE(SUM(amount_minor), 0)::BIGINT AS fuel_reimbursed_minor
                    FROM wallet.ledger_entries
                    WHERE reason = 'fuel_reimbursement'
                      AND direction = 'CREDIT'
                      AND trip_id IS NOT NULL
                    GROUP BY trip_id
                ) wl ON wl.trip_id = t.id
                WHERE t.status = 'completed'
                  AND COALESCE(t.ended_at, t.created_at) > %s
                ORDER BY watermark_ts ASC
                LIMIT 5000;
            """
            cur.execute(query, (last_watermark,))
            rows = cur.fetchall()
            stats["extracted"] = len(rows)
            logger.info(f"Extracted {len(rows)} completed trips since {last_watermark}.")

            if rows:
                fact_records: List[Tuple[Any, ...]] = []
                issue_records: List[Tuple[Any, ...]] = []
                max_watermark = last_watermark

                for r in rows:
                    (
                        trip_id,
                        company_id,
                        kind,
                        started_at,
                        ended_at,
                        watermark_ts,
                        distance_km_raw,
                        seats_offered_raw,
                        seats_used_raw,
                        fuel_reimbursed_minor,
                    ) = r

                    if watermark_ts and watermark_ts > max_watermark:
                        max_watermark = watermark_ts

                    if company_id is None:
                        issue_records.append(
                            (
                                "core_trips",
                                str(trip_id),
                                "MISSING_COMPANY_ID",
                                json.dumps({"kind": kind, "started_at": str(started_at)}),
                            )
                        )
                        continue

                    distance_km = max(0.0, float(distance_km_raw or 0.0))
                    seats_used = max(1, int(seats_used_raw or 1))
                    seats_offered = max(seats_used, int(seats_offered_raw or seats_used))
                    occupancy = round(float(seats_used), 2)
                    co2_kg = round(distance_km * BASELINE_CO2_KG_PER_KM, 3)
                    co2_avoided_kg = round(
                        max(0.0, (seats_used - 1) * distance_km * BASELINE_CO2_KG_PER_KM),
                        3,
                    )

                    fact_records.append(
                        (
                            trip_id,
                            company_id,
                            "Unassigned",
                            kind,
                            started_at,
                            ended_at,
                            round(distance_km, 3),
                            occupancy,
                            seats_offered,
                            seats_used,
                            int(fuel_reimbursed_minor or 0),
                            co2_kg,
                            co2_avoided_kg,
                            None,
                            None,
                        )
                    )

                if issue_records:
                    execute_values(
                        cur,
                        """
                        INSERT INTO analytics.etl_issues (
                            source, record_identifier, issue_type, details
                        ) VALUES %s
                        """,
                        issue_records,
                    )
                    stats["issues"] = len(issue_records)
                    logger.warning(
                        f"Logged {len(issue_records)} ETL data-quality issues to analytics.etl_issues."
                    )

                if fact_records:
                    # 3. Idempotent Batch Upsert into analytics.fact_trips
                    upsert_sql = """
                        INSERT INTO analytics.fact_trips (
                            trip_id, company_id, department, kind, started_at, ended_at,
                            distance_km, occupancy, seats_offered, seats_used,
                            fuel_reimbursed_minor, co2_kg, co2_avoided_kg,
                            origin_zone_id, dest_zone_id
                        ) VALUES %s
                        ON CONFLICT (trip_id) DO UPDATE SET
                            distance_km = EXCLUDED.distance_km,
                            occupancy = EXCLUDED.occupancy,
                            seats_offered = EXCLUDED.seats_offered,
                            seats_used = EXCLUDED.seats_used,
                            fuel_reimbursed_minor = EXCLUDED.fuel_reimbursed_minor,
                            co2_kg = EXCLUDED.co2_kg,
                            co2_avoided_kg = EXCLUDED.co2_avoided_kg,
                            loaded_at = now();
                    """
                    execute_values(cur, upsert_sql, fact_records)
                    stats["upserted"] = len(fact_records)
                    logger.info(
                        f"Successfully upserted {len(fact_records)} records into fact_trips."
                    )

                # 4. Advance watermark using the exact filter timestamp column
                cur.execute(
                    """
                    INSERT INTO analytics.etl_watermarks (
                        source, last_loaded_at, records_processed, updated_at
                    )
                    VALUES ('core_trips', %s, %s, now())
                    ON CONFLICT (source) DO UPDATE SET
                        last_loaded_at = EXCLUDED.last_loaded_at,
                        records_processed = analytics.etl_watermarks.records_processed + EXCLUDED.records_processed,
                        updated_at = now();
                    """,
                    (max_watermark, len(fact_records)),
                )

            # Commit operational upserts & watermark before concurrent view refreshes
            conn.commit()

        # 5. Concurrent Materialized View Refresh (must run outside transaction block)
        mvs = [
            "analytics.mv_trips_by_department_day",
            "analytics.mv_occupancy_by_route_day",
            "analytics.mv_fuel_reimbursed_month",
            "analytics.mv_co2_by_company_month",
            "analytics.mv_zone_flow_hour",
        ]
        conn.autocommit = True
        with conn.cursor() as mv_cur:
            for mv in mvs:
                if mv not in ALLOWED_MVS:
                    raise ValueError(f"Disallowed materialized view target: {mv}")
                logger.info(f"Refreshing materialized view: {mv} CONCURRENTLY...")
                mv_cur.execute(f"REFRESH MATERIALIZED VIEW CONCURRENTLY {mv};")

        logger.info("ETL pipeline cycle completed successfully.")

    except Exception as e:
        if not conn.autocommit:
            conn.rollback()
        logger.error(f"ETL pipeline cycle failed: {e}", exc_info=True)
        stats["errors"] += 1
        raise
    finally:
        conn.close()

    return stats


if __name__ == "__main__":
    try:
        run_etl_pipeline()
    except Exception:
        sys.exit(1)
