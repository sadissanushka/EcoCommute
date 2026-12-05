/**
 * Module 3: Append-Only Double-Entry Ledger Service
 * 
 * Rules:
 * 1. Append-only: Updates, Deletes, and Truncates are rejected by database triggers.
 * 2. Balance consistency: sum(CREDIT) === sum(DEBIT) for every transaction ID (txn_id).
 * 3. Idempotency: All entries require unique idempotency_key. Duplicate keys are idempotent.
 * 4. Money representation: Strict 64-bit integer minor units (LKR cents).
 */

import { Pool, PoolClient } from 'pg';
import crypto from 'crypto';
import { pool } from '../db/pool';

export interface WalletAccount {
  id: number;
  ownerType: 'user' | 'company' | 'system';
  ownerId: number;
  currency: string;
  createdAt: Date;
}

export interface AccountBalance {
  accountId: number;
  ownerType: 'user' | 'company' | 'system';
  ownerId: number;
  currency: string;
  balanceMinor: number;
  balanceLkr: number;
  entryCount: number;
  lastActivityAt: Date | null;
}

export interface LedgerLegInput {
  accountId: number;
  userId?: number;
  tripId?: number;
  amountMinor: number;
  direction: 'CREDIT' | 'DEBIT';
  reason: 'trip_share' | 'fuel_reimbursement' | 'topup' | 'adjustment';
  idempotencyKey: string;
}

export interface PostTransactionParams {
  txnId?: string;
  legs: LedgerLegInput[];
  notes?: string;
}

export interface LedgerEntryRecord {
  id: number;
  txnId: string;
  accountId: number;
  tripId: number | null;
  userId: number | null;
  amountMinor: number;
  direction: 'CREDIT' | 'DEBIT';
  reason: string;
  idempotencyKey: string;
  createdAt: Date;
}

export class LedgerError extends Error {
  constructor(public code: string, message: string, public details: Record<string, any> = {}) {
    super(message);
    this.name = 'LedgerError';
  }
}

export class LedgerService {
  constructor(private readonly dbPool: Pool = pool) {}

  /**
   * Retrieves or lazily creates a wallet account for a user, company, or system entity.
   */
  async getOrCreateAccount(
    ownerType: 'user' | 'company' | 'system',
    ownerId: number,
    currency = 'LKR',
    client?: PoolClient
  ): Promise<WalletAccount> {
    const runner = client || this.dbPool;

    // Fast path: find existing
    const existing = await runner.query(
      `SELECT id, owner_type AS "ownerType", owner_id AS "ownerId", currency, created_at AS "createdAt"
       FROM wallet.accounts
       WHERE owner_type = $1 AND owner_id = $2 AND currency = $3`,
      [ownerType, ownerId, currency]
    );

    if (existing.rows.length > 0) {
      return existing.rows[0];
    }

    // Insert new account
    const inserted = await runner.query(
      `INSERT INTO wallet.accounts (owner_type, owner_id, currency)
       VALUES ($1, $2, $3)
       ON CONFLICT (owner_type, owner_id, currency) DO UPDATE SET currency = EXCLUDED.currency
       RETURNING id, owner_type AS "ownerType", owner_id AS "ownerId", currency, created_at AS "createdAt"`,
      [ownerType, ownerId, currency]
    );

    return inserted.rows[0];
  }

  /**
   * Reads derived balance from calculated view wallet.account_balances
   */
  async getBalance(accountId: number, client?: PoolClient): Promise<AccountBalance> {
    const runner = client || this.dbPool;
    const res = await runner.query(
      `SELECT 
         account_id AS "accountId",
         owner_type AS "ownerType",
         owner_id AS "ownerId",
         currency,
         balance_minor::BIGINT AS "balanceMinor",
         entry_count::INT AS "entryCount",
         last_activity_at AS "lastActivityAt"
       FROM wallet.account_balances
       WHERE account_id = $1`,
      [accountId]
    );

    if (res.rows.length === 0) {
      throw new LedgerError('ACCOUNT_NOT_FOUND', `Account with ID ${accountId} not found`);
    }

    const row = res.rows[0];
    const balanceMinor = parseInt(row.balanceMinor, 10);
    return {
      accountId: row.accountId,
      ownerType: row.ownerType,
      ownerId: row.ownerId,
      currency: row.currency,
      balanceMinor,
      balanceLkr: Number((balanceMinor / 100).toFixed(2)),
      entryCount: row.entryCount,
      lastActivityAt: row.lastActivityAt,
    };
  }

  /**
   * Computes actual CO2 emissions avoided (kg) from persisted bookings/trips for a user
   * against single-occupancy vehicle baseline (0.171 kg CO2/km).
   */
  async getUserCo2SavedKg(userId: number): Promise<number> {
    try {
      const res = await this.dbPool.query(
        `SELECT COALESCE(SUM(sr.distance_m), 0) AS total_distance_m
         FROM booking.bookings b
         JOIN booking.shuttle_trips st ON st.id = b.trip_id
         JOIN booking.shuttle_routes sr ON sr.id = st.route_id
         WHERE b.user_id = $1 AND b.status IN ('confirmed', 'boarded', 'completed')`,
        [userId]
      );
      const distanceKm = Number(res.rows[0]?.total_distance_m || 0) / 1000;
      return Number((distanceKm * 0.171).toFixed(2));
    } catch {
      return 0;
    }
  }

  /**
   * Reads derived balance by owner type and owner id
   */
  async getBalanceByOwner(
    ownerType: 'user' | 'company' | 'system',
    ownerId: number,
    currency = 'LKR'
  ): Promise<AccountBalance> {
    const account = await this.getOrCreateAccount(ownerType, ownerId, currency);
    return this.getBalance(account.id);
  }

  private validateTransactionLegs(legs: LedgerLegInput[]): void {
    if (!legs || legs.length === 0) {
      throw new LedgerError('EMPTY_TRANSACTION', 'Transaction must contain at least two balancing legs');
    }

    let totalCredits = 0;
    let totalDebits = 0;

    for (const leg of legs) {
      if (!Number.isInteger(leg.amountMinor) || leg.amountMinor <= 0) {
        throw new LedgerError('INVALID_AMOUNT', `Amount must be a positive integer in minor units: ${leg.amountMinor}`);
      }
      if (leg.direction === 'CREDIT') {
        totalCredits += leg.amountMinor;
      } else if (leg.direction === 'DEBIT') {
        totalDebits += leg.amountMinor;
      } else {
        throw new LedgerError('INVALID_DIRECTION', 'Direction must be CREDIT or DEBIT');
      }
    }

    if (totalCredits !== totalDebits) {
      throw new LedgerError(
        'UNBALANCED_TRANSACTION',
        `Transaction is not balanced: total credits (${totalCredits}) != total debits (${totalDebits})`
      );
    }
  }

  private async executeTransactionOnClient(
    client: PoolClient,
    params: { txnId: string; legs: LedgerLegInput[]; enforceNonNegativeAccountIds?: number[] }
  ): Promise<{ txnId: string; entries: LedgerEntryRecord[] }> {
    const { txnId, legs, enforceNonNegativeAccountIds } = params;

    // 1. Check for existing idempotency keys
    const keys = legs.map((l) => l.idempotencyKey);
    const existing = await client.query(
      `SELECT id, txn_id AS "txnId", account_id AS "accountId", trip_id AS "tripId",
              user_id AS "userId", amount_minor AS "amountMinor", direction, reason,
              idempotency_key AS "idempotencyKey", created_at AS "createdAt"
       FROM wallet.ledger_entries
       WHERE idempotency_key = ANY($1::text[])`,
      [keys]
    );

    if (existing.rows.length > 0) {
      return {
        txnId: existing.rows[0].txnId,
        entries: existing.rows.map((r: any) => ({
          ...r,
          amountMinor: parseInt(r.amountMinor, 10),
        })),
      };
    }

    // 2. Optional overdraft prevention for debited user accounts (locked in deterministic ID order)
    if (enforceNonNegativeAccountIds && enforceNonNegativeAccountIds.length > 0) {
      const sortedIds = Array.from(new Set(enforceNonNegativeAccountIds)).sort((a, b) => a - b);
      await client.query(
        'SELECT id FROM wallet.accounts WHERE id = ANY($1::bigint[]) ORDER BY id ASC FOR UPDATE',
        [sortedIds]
      );
      const balRes = await client.query(
        `SELECT account_id AS "accountId",
                COALESCE(SUM(CASE WHEN direction = 'CREDIT' THEN amount_minor ELSE -amount_minor END), 0)::BIGINT AS "balanceMinor"
         FROM wallet.ledger_entries
         WHERE account_id = ANY($1::bigint[])
         GROUP BY account_id`,
        [sortedIds]
      );
      const balanceByAcc = new Map<number, number>();
      for (const row of balRes.rows) {
        balanceByAcc.set(Number(row.accountId), parseInt(row.balanceMinor, 10));
      }
      const debitsByAcc = new Map<number, number>();
      for (const leg of legs) {
        if (leg.direction === 'DEBIT' && sortedIds.includes(leg.accountId)) {
          debitsByAcc.set(leg.accountId, (debitsByAcc.get(leg.accountId) || 0) + leg.amountMinor);
        }
      }
      for (const [accId, reqDebit] of debitsByAcc.entries()) {
        const current = balanceByAcc.get(accId) || 0;
        if (current < reqDebit) {
          throw new LedgerError(
            'INSUFFICIENT_FUNDS',
            `Account ${accId} has insufficient balance (${current} < ${reqDebit} minor units)`,
            { accountId: accId, availableMinor: current, requiredMinor: reqDebit }
          );
        }
      }
    }

    // 3. Insert each leg
    const insertedEntries: LedgerEntryRecord[] = [];
    for (const leg of legs) {
      const insertRes = await client.query(
        `INSERT INTO wallet.ledger_entries (
           txn_id, account_id, trip_id, user_id, amount_minor, direction, reason, idempotency_key
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id, txn_id AS "txnId", account_id AS "accountId", trip_id AS "tripId",
                   user_id AS "userId", amount_minor AS "amountMinor", direction, reason,
                   idempotency_key AS "idempotencyKey", created_at AS "createdAt"`,
        [
          txnId,
          leg.accountId,
          leg.tripId || null,
          leg.userId || null,
          leg.amountMinor,
          leg.direction,
          leg.reason,
          leg.idempotencyKey,
        ]
      );

      const row = insertRes.rows[0];
      insertedEntries.push({
        ...row,
        amountMinor: parseInt(row.amountMinor, 10),
      });
    }

    return { txnId, entries: insertedEntries };
  }

  /**
   * Posts an atomic, balanced, idempotent multi-legged double-entry transaction.
   */
  async postTransaction(params: PostTransactionParams): Promise<{ txnId: string; entries: LedgerEntryRecord[] }> {
    const { legs } = params;
    const txnId = params.txnId || crypto.randomUUID();
    this.validateTransactionLegs(legs);

    const client = await this.dbPool.connect();
    try {
      await client.query('BEGIN');
      const result = await this.executeTransactionOnClient(client, { txnId, legs });
      await client.query('COMMIT');
      return result;
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => {});
      if (err.code === '23505') {
        throw new LedgerError('DUPLICATE_IDEMPOTENCY_KEY', 'Duplicate idempotency key detected concurrently');
      }
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Settles a shared carpool trip between driver and multiple passengers on a single atomic PoolClient.
   */
  async settleTripSplit(params: {
    tripId: number;
    driverUserId: number;
    passengerSplits: Array<{ userId: number; shareMinor: number }>;
  }): Promise<{ txnId: string; totalSettledMinor: number; entries: LedgerEntryRecord[] }> {
    const { tripId, driverUserId, passengerSplits } = params;

    const validSplits = passengerSplits.filter((s) => s.shareMinor > 0);
    if (validSplits.length === 0) {
      return { txnId: crypto.randomUUID(), totalSettledMinor: 0, entries: [] };
    }

    const client = await this.dbPool.connect();
    try {
      await client.query('BEGIN');

      const driverAccount = await this.getOrCreateAccount('user', driverUserId, 'LKR', client);

      const legs: LedgerLegInput[] = [];
      const passengerAccountIds: number[] = [];
      let totalPassengerSumMinor = 0;

      for (const split of validSplits) {
        const passengerAccount = await this.getOrCreateAccount('user', split.userId, 'LKR', client);
        totalPassengerSumMinor += split.shareMinor;
        passengerAccountIds.push(passengerAccount.id);

        legs.push({
          accountId: passengerAccount.id,
          userId: split.userId,
          tripId,
          amountMinor: split.shareMinor,
          direction: 'DEBIT',
          reason: 'trip_share',
          idempotencyKey: `trip:${tripId}:settle:passenger:${split.userId}`,
        });
      }

      legs.push({
        accountId: driverAccount.id,
        userId: driverUserId,
        tripId,
        amountMinor: totalPassengerSumMinor,
        direction: 'CREDIT',
        reason: 'trip_share',
        idempotencyKey: `trip:${tripId}:settle:driver:${driverUserId}`,
      });

      const txnId = crypto.randomUUID();
      this.validateTransactionLegs(legs);
      const res = await this.executeTransactionOnClient(client, {
        txnId,
        legs,
        enforceNonNegativeAccountIds: passengerAccountIds,
      });

      await client.query('COMMIT');
      return {
        txnId: res.txnId,
        totalSettledMinor: totalPassengerSumMinor,
        entries: res.entries,
      };
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => {});
      if (err.code === '23505') {
        throw new LedgerError('DUPLICATE_IDEMPOTENCY_KEY', 'Duplicate idempotency key detected concurrently');
      }
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Top-up wallet balance atomically on a single PoolClient.
   */
  async topupWallet(params: {
    ownerType: 'user' | 'company';
    ownerId: number;
    amountMinor: number;
    systemFundingAccountName?: string;
    idempotencyKey: string;
  }): Promise<{ txnId: string; newBalance: AccountBalance }> {
    const { ownerType, ownerId, amountMinor, idempotencyKey } = params;

    if (!Number.isInteger(amountMinor) || amountMinor <= 0) {
      throw new LedgerError('INVALID_AMOUNT', 'Top-up amount must be a positive integer in minor units');
    }

    const client = await this.dbPool.connect();
    try {
      await client.query('BEGIN');

      const systemAccount = await this.getOrCreateAccount('system', 1, 'LKR', client);
      const destAccount = await this.getOrCreateAccount(ownerType, ownerId, 'LKR', client);

      const txnId = crypto.randomUUID();
      const legs: LedgerLegInput[] = [
        {
          accountId: systemAccount.id,
          amountMinor,
          direction: 'DEBIT',
          reason: 'topup',
          idempotencyKey: `${idempotencyKey}:system_debit`,
        },
        {
          accountId: destAccount.id,
          userId: ownerType === 'user' ? ownerId : undefined,
          amountMinor,
          direction: 'CREDIT',
          reason: 'topup',
          idempotencyKey: `${idempotencyKey}:dest_credit`,
        },
      ];

      this.validateTransactionLegs(legs);
      const result = await this.executeTransactionOnClient(client, { txnId, legs });
      const newBalance = await this.getBalance(destAccount.id, client);

      await client.query('COMMIT');
      return { txnId: result.txnId, newBalance };
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => {});
      if (err.code === '23505') {
        throw new LedgerError('DUPLICATE_IDEMPOTENCY_KEY', 'Duplicate idempotency key detected concurrently');
      }
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Fetches paginated transaction history for an account
   */
  async getTransactionHistory(
    accountId: number,
    limit = 50,
    offset = 0
  ): Promise<{ total: number; entries: LedgerEntryRecord[] }> {
    const countRes = await this.dbPool.query(
      `SELECT COUNT(*)::INT AS total FROM wallet.ledger_entries WHERE account_id = $1`,
      [accountId]
    );

    const res = await this.dbPool.query(
      `SELECT 
         id, txn_id AS "txnId", account_id AS "accountId", trip_id AS "tripId",
         user_id AS "userId", amount_minor::BIGINT AS "amountMinor", direction, reason,
         idempotency_key AS "idempotencyKey", created_at AS "createdAt"
       FROM wallet.ledger_entries
       WHERE account_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2 OFFSET $3`,
      [accountId, limit, offset]
    );

    return {
      total: countRes.rows[0]?.total || 0,
      entries: res.rows.map((r: any) => ({
        ...r,
        amountMinor: parseInt(r.amountMinor, 10),
      })),
    };
  }
}
