/**
 * Module 5: Privacy Budget Ledger & Query Cache
 * Tracks cumulative epsilon expenditure under sequential composition and provides
 * idempotent caching to mitigate differential privacy reconstruction / averaging attacks.
 */

import crypto from 'crypto';
import { Pool, PoolClient } from 'pg';
import { pool } from '../db/pool';

export class BudgetExhaustedError extends Error {
  constructor(public principalId: string, public remainingBudget: number, public requestedEpsilon: number) {
    super(
      `Privacy budget exhausted for principal '${principalId}'. Remaining: ${remainingBudget}, Requested: ${requestedEpsilon}`
    );
    this.name = 'BudgetExhaustedError';
  }
}

export interface BudgetStatus {
  principalId: string;
  dataset: string;
  totalBudget: number;
  totalSpent: number;
  remainingBudget: number;
  queryCount: number;
}

type QueryRunner = Pick<Pool, 'query'> | PoolClient;

export class PrivacyBudgetService {
  private readonly principalLocks = new Map<string, Promise<any>>();

  constructor(
    private readonly dbPool: Pool = pool,
    private readonly defaultTotalBudget = 5.0 // total epsilon per principal
  ) {}

  /**
   * Generates a deterministic SHA-256 hash for query deduplication.
   */
  hashQuery(dataset: string, params: Record<string, any>, epsilon: number): string {
    const sortedParams: Record<string, any> = {};
    for (const key of Object.keys(params || {}).sort()) {
      sortedParams[key] = params[key];
    }
    const serialized = JSON.stringify({ dataset, epsilon, params: sortedParams });
    return crypto.createHash('sha256').update(serialized).digest('hex');
  }

  private async runSerialized<T>(lockKey: string, task: () => Promise<T>): Promise<T> {
    const prev = this.principalLocks.get(lockKey) || Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => gate);
    this.principalLocks.set(lockKey, chained);

    await prev;
    try {
      return await task();
    } finally {
      release();
      if (this.principalLocks.get(lockKey) === chained) {
        this.principalLocks.delete(lockKey);
      }
    }
  }

  /**
   * Retrieves current cumulative budget expenditure for a principal.
   */
  async getBudgetStatus(
    principalId: string,
    dataset = 'colombo_commute_flows',
    runner: QueryRunner = this.dbPool
  ): Promise<BudgetStatus> {
    const res = await runner.query(
      `SELECT 
         COALESCE(SUM(epsilon_spent), 0)::REAL AS total_spent,
         COUNT(id)::INT AS query_count
       FROM analytics.privacy_budget_ledger
       WHERE principal_id = $1 AND dataset = $2`,
      [principalId, dataset]
    );

    const totalSpent = Number(res.rows[0]?.total_spent || 0);
    const queryCount = Number(res.rows[0]?.query_count || 0);
    const remainingBudget = Math.max(0, Number((this.defaultTotalBudget - totalSpent).toFixed(4)));

    return {
      principalId,
      dataset,
      totalBudget: this.defaultTotalBudget,
      totalSpent,
      remainingBudget,
      queryCount,
    };
  }

  /**
   * Checks for a cached result for an identical past query.
   * Cached results cost 0 epsilon to prevent the averaging attack.
   */
  async getCachedResult(queryHash: string, runner: QueryRunner = this.dbPool): Promise<any | null> {
    const res = await runner.query(
      `SELECT cached_result 
       FROM analytics.privacy_budget_ledger 
       WHERE query_hash = $1 
       LIMIT 1`,
      [queryHash]
    );

    if (res.rows.length > 0 && res.rows[0].cached_result) {
      return res.rows[0].cached_result;
    }
    return null;
  }

  /**
   * Evaluates query budget, checks cache, deducts epsilon, and stores noisy output atomically.
   */
  async executePrivatizedQuery<T>(
    principalId: string,
    dataset: string,
    queryParams: Record<string, any>,
    epsilon: number,
    generatorFn: () => Promise<T>
  ): Promise<{ data: T; isCached: boolean; budget: BudgetStatus }> {
    if (!Number.isFinite(epsilon) || epsilon <= 0) {
      throw new RangeError(`Epsilon must be a finite positive number: ${epsilon}`);
    }

    const queryHash = this.hashQuery(dataset, queryParams, epsilon);
    const lockKey = `${principalId}:${dataset}`;

    return this.runSerialized(lockKey, async () => {
      const canConnect = typeof (this.dbPool as any).connect === 'function';
      if (!canConnect) {
        const cached = await this.getCachedResult(queryHash);
        if (cached) {
          const budget = await this.getBudgetStatus(principalId, dataset);
          return { data: cached, isCached: true, budget };
        }
        const currentStatus = await this.getBudgetStatus(principalId, dataset);
        if (currentStatus.remainingBudget < epsilon) {
          throw new BudgetExhaustedError(principalId, currentStatus.remainingBudget, epsilon);
        }
        const result = await generatorFn();
        await this.dbPool.query(
          `INSERT INTO analytics.privacy_budget_ledger (
             principal_id, dataset, epsilon_spent, query_hash, cached_result
           ) VALUES ($1, $2, $3, $4, $5)`,
          [principalId, dataset, epsilon, queryHash, JSON.stringify(result)]
        );
        const updatedBudget = await this.getBudgetStatus(principalId, dataset);
        return { data: result, isCached: false, budget: updatedBudget };
      }

      const client = await this.dbPool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [lockKey]);

        const cached = await this.getCachedResult(queryHash, client);
        if (cached) {
          const budget = await this.getBudgetStatus(principalId, dataset, client);
          await client.query('COMMIT');
          return { data: cached, isCached: true, budget };
        }

        const currentStatus = await this.getBudgetStatus(principalId, dataset, client);
        if (currentStatus.remainingBudget < epsilon) {
          throw new BudgetExhaustedError(principalId, currentStatus.remainingBudget, epsilon);
        }

        const result = await generatorFn();
        await client.query(
          `INSERT INTO analytics.privacy_budget_ledger (
             principal_id, dataset, epsilon_spent, query_hash, cached_result
           ) VALUES ($1, $2, $3, $4, $5)`,
          [principalId, dataset, epsilon, queryHash, JSON.stringify(result)]
        );

        const updatedBudget = await this.getBudgetStatus(principalId, dataset, client);
        await client.query('COMMIT');
        return { data: result, isCached: false, budget: updatedBudget };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    });
  }
}
