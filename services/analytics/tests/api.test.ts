import request from 'supertest';
import jwt from 'jsonwebtoken';
import { app } from '../src/index';
import { pool } from '../src/db/pool';
import { JWT_SECRET } from '../src/middleware/auth';

describe('Analytics & Privacy Service HTTP Endpoints', () => {
  afterAll(async () => {
    await pool.end();
  });

  describe('GET /health', () => {
    it('returns healthy status and module 5 metadata', async () => {
      const res = await request(app).get('/health');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('healthy');
      expect(res.body.module).toBe(5);
      expect(res.body.service).toBe('analytics-privacy-service');
    });
  });

  describe('Authentication & Access Control Enforcement', () => {
    it('rejects unauthenticated requests to /analytics/summary with 401', async () => {
      const res = await request(app).get('/analytics/summary');
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    });

    it('rejects unauthenticated requests to /gov/flows with 401', async () => {
      const res = await request(app).get('/gov/flows');
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    });

    it('rejects non-admin employee on /analytics/summary with 403 FORBIDDEN', async () => {
      const empToken = jwt.sign(
        { sub: '5', userId: 5, email: 'emp@syscolabs.com', role: 'employee', companyId: 1 },
        JWT_SECRET,
        { expiresIn: '1h' }
      );
      const res = await request(app)
        .get('/analytics/summary')
        .set('Authorization', `Bearer ${empToken}`);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    it('rejects admin token lacking companyId with 403 MISSING_TENANT_CONTEXT', async () => {
      const noTenantAdmin = jwt.sign(
        { sub: '1', userId: 1, email: 'admin@platform.com', role: 'admin' },
        JWT_SECRET,
        { expiresIn: '1h' }
      );
      const res = await request(app)
        .get('/analytics/summary')
        .set('Authorization', `Bearer ${noTenantAdmin}`);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('MISSING_TENANT_CONTEXT');
    });

    it('rejects inverted date range on /analytics/summary with 400 INVALID_DATE_RANGE', async () => {
      const adminToken = jwt.sign(
        { sub: '1', userId: 1, email: 'admin@syscolabs.com', role: 'admin', companyId: 1 },
        JWT_SECRET,
        { expiresIn: '1h' }
      );
      const res = await request(app)
        .get('/analytics/summary?from=2026-10-10&to=2026-10-01')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_DATE_RANGE');
    });

    it('rejects invalid epsilon or k threshold on /gov/flows with 400 VALIDATION_ERROR', async () => {
      const govToken = jwt.sign(
        { sub: '9', userId: 9, email: 'planner@gov.lk', role: 'policymaker' },
        JWT_SECRET,
        { expiresIn: '1h' }
      );
      const res = await request(app)
        .get('/gov/flows?epsilon=-1&k=1')
        .set('Authorization', `Bearer ${govToken}`);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });
  });
});
