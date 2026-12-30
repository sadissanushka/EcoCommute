import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { authRouter } from '../src/routes/auth.routes';
import { requireAuth, requireRole, requireVerified, signJwtToken } from '../src/middleware/auth';
import { pool } from '../src/db/pool';

const app = express();
app.use(express.json());
app.use('/auth', authRouter);

// Test routes for middleware verification
app.get('/test/protected', requireAuth, (req, res) => {
  res.json({ message: 'ok', user: req.user });
});

app.get('/test/admin-only', requireAuth, requireRole('admin'), (req, res) => {
  res.json({ message: 'admin access granted' });
});

app.get('/test/driver-or-admin', requireAuth, requireRole('driver', 'admin'), (req, res) => {
  res.json({ message: 'authorized' });
});

app.get('/test/verified-only', requireAuth, requireVerified, (req, res) => {
  res.json({ message: 'verified access' });
});

describe('Module 2 - Authentication Service Tests (Interim Step 1.5)', () => {
  afterAll(async () => {
    await pool.end();
  });

  describe('Registration Validation', () => {
    test('POST /auth/register rejects missing fields with 400 and validation details', async () => {
      const res = await request(app).post('/auth/register').send({});
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(res.body.error.details).toHaveProperty('email');
      expect(res.body.error.details).toHaveProperty('password');
      expect(res.body.error.details).toHaveProperty('fullName');
    });

    test('POST /auth/register rejects password shorter than 8 characters', async () => {
      const res = await request(app).post('/auth/register').send({
        email: 'test@syscolabs.com',
        password: 'short',
        fullName: 'Test User',
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(res.body.error.details.password).toBeDefined();
    });

    test('POST /auth/register rejects attempt to register with role admin', async () => {
      const res = await request(app).post('/auth/register').send({
        email: 'admin.attempt@syscolabs.com',
        password: 'Password123!',
        fullName: 'Attacker Admin',
        role: 'admin',
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_ROLE');
    });

    test('POST /auth/register rejects attempt to register with role driver', async () => {
      const res = await request(app).post('/auth/register').send({
        email: 'driver.attempt@syscolabs.com',
        password: 'Password123!',
        fullName: 'Attacker Driver',
        role: 'driver',
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_ROLE');
    });
  });

  describe('Login & Authentication Failures', () => {
    test('POST /auth/login rejects unregistered email with 401', async () => {
      jest.spyOn(pool, 'query').mockImplementationOnce(async () => ({
        rows: [],
        command: '',
        rowCount: 0,
        oid: 0,
        fields: [],
      }) as any);

      const res = await request(app).post('/auth/login').send({
        email: 'unknown@syscolabs.com',
        password: 'Password123!',
      });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
    });

    test('POST /auth/login rejects wrong password with 401 and tracks failed attempts', async () => {
      const realHash = await bcrypt.hash('CorrectPassword123!', 10);
      jest.spyOn(pool, 'query')
        .mockImplementationOnce(async () => ({
          rows: [{
            id: 1,
            email: 'user@syscolabs.com',
            role: 'employee',
            company_id: 1,
            corporate_verified: true,
            password_hash: realHash,
            failed_attempts: 2,
            locked_until: null,
          }],
        }) as any)
        .mockImplementationOnce(async () => ({ rows: [] }) as any); // update query

      const res = await request(app).post('/auth/login').send({
        email: 'user@syscolabs.com',
        password: 'WrongPassword!',
      });

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
    });

    test('POST /auth/login rejects temporarily locked account with 429', async () => {
      const futureLock = new Date(Date.now() + 600000); // 10 minutes from now
      jest.spyOn(pool, 'query').mockImplementationOnce(async () => ({
        rows: [{
          id: 1,
          email: 'locked@syscolabs.com',
          role: 'employee',
          company_id: 1,
          corporate_verified: true,
          password_hash: '$2a$10$dummyhash',
          failed_attempts: 5,
          locked_until: futureLock.toISOString(),
        }],
      }) as any);

      const res = await request(app).post('/auth/login').send({
        email: 'locked@syscolabs.com',
        password: 'Password123!',
      });

      expect(res.status).toBe(429);
      expect(res.body.error.code).toBe('ACCOUNT_LOCKED');
    });
  });

  describe('JWT Verification & RBAC Middleware', () => {
    test('Unauthenticated request to protected route returns 401', async () => {
      const res = await request(app).get('/test/protected');
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    });

    test('Malformed or expired token returns 401', async () => {
      const res = await request(app)
        .get('/test/protected')
        .set('Authorization', 'Bearer invalid.jwt.token');
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_TOKEN');
    });

    test('Valid JWT grants access and populates req.user', async () => {
      const token = signJwtToken({
        sub: '5',
        userId: 5,
        email: 'emp1@syscolabs.com',
        role: 'employee',
        companyId: 1,
        corporateVerified: true,
        verified: true,
      });

      const res = await request(app)
        .get('/test/protected')
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body.user.userId).toBe(5);
      expect(res.body.user.role).toBe('employee');
      expect(res.body.user.verified).toBe(true);
    });

    test('Wrong role returns 403 Forbidden', async () => {
      // User is an employee, but endpoint requires admin
      const employeeToken = signJwtToken({
        sub: '5',
        userId: 5,
        email: 'emp1@syscolabs.com',
        role: 'employee',
        companyId: 1,
        corporateVerified: true,
        verified: true,
      });

      const res = await request(app)
        .get('/test/admin-only')
        .set('Authorization', `Bearer ${employeeToken}`);

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
      expect(res.body.error.message).toContain('Access denied');
    });

    test('Matching role returns 200 OK', async () => {
      const adminToken = signJwtToken({
        sub: '1',
        userId: 1,
        email: 'admin@syscolabs.com',
        role: 'admin',
        companyId: 1,
        corporateVerified: true,
        verified: true,
      });

      const res = await request(app)
        .get('/test/admin-only')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.message).toBe('admin access granted');
    });

    test('requireVerified denies access to unverified user with 403', async () => {
      const unverifiedToken = signJwtToken({
        sub: '9',
        userId: 9,
        email: 'unverified@syscolabs.com',
        role: 'employee',
        companyId: 1,
        corporateVerified: false,
        verified: false,
      });

      const res = await request(app)
        .get('/test/verified-only')
        .set('Authorization', `Bearer ${unverifiedToken}`);

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('UNVERIFIED_CORPORATE_EMAIL');
    });
  });

  describe('Security & Profile Hardening', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    // TEMPORARY (demo): registration accepts any valid email domain.
    const newUserRow = (email: string, companyId: number | null) => ({
      id: 50,
      company_id: companyId,
      email,
      full_name: 'Demo User',
      role: 'employee',
      corporate_verified: false,
      created_at: new Date().toISOString(),
    });

    test('POST /auth/register accepts a personal email domain (gmail.com) without a company', async () => {
      const mockClient = {
        query: jest.fn()
          .mockResolvedValueOnce({ rows: [] }) // BEGIN
          .mockResolvedValueOnce({ rows: [] }) // email exists check
          .mockResolvedValueOnce({ rows: [] }) // no company owns gmail.com
          .mockResolvedValueOnce({ rows: [newUserRow('someone@gmail.com', null)] }) // INSERT user
          .mockResolvedValueOnce({ rows: [] }) // INSERT credentials
          .mockResolvedValueOnce({ rows: [] }) // INSERT refresh token
          .mockResolvedValueOnce({ rows: [] }), // COMMIT
        release: jest.fn(),
      };
      (jest.spyOn(pool, 'connect') as jest.SpyInstance).mockResolvedValueOnce(mockClient);

      const res = await request(app).post('/auth/register').send({
        email: 'someone@gmail.com',
        password: 'Password123!',
        fullName: 'Demo User',
      });

      expect(res.status).toBe(201);
      expect(res.body.user.email).toBe('someone@gmail.com');
      expect(res.body.user.companyId).toBeNull();
      expect(res.body.user.corporateVerified).toBe(false);
      const insertCall = mockClient.query.mock.calls.find(([sql]: [string]) =>
        String(sql).includes('INSERT INTO core.users')
      );
      expect(insertCall[1][0]).toBeNull(); // company_id
      expect(mockClient.release).toHaveBeenCalled();
    });

    test('POST /auth/register accepts an email whose domain differs from the selected company', async () => {
      const mockClient = {
        query: jest.fn()
          .mockResolvedValueOnce({ rows: [] }) // BEGIN
          .mockResolvedValueOnce({ rows: [] }) // email exists check
          .mockResolvedValueOnce({ rows: [{ id: 1 }] }) // selected company exists
          .mockResolvedValueOnce({ rows: [newUserRow('someone@gmail.com', 1)] }) // INSERT user
          .mockResolvedValueOnce({ rows: [] }) // INSERT credentials
          .mockResolvedValueOnce({ rows: [] }) // INSERT refresh token
          .mockResolvedValueOnce({ rows: [] }), // COMMIT
        release: jest.fn(),
      };
      (jest.spyOn(pool, 'connect') as jest.SpyInstance).mockResolvedValueOnce(mockClient);

      const res = await request(app).post('/auth/register').send({
        email: 'someone@gmail.com',
        password: 'Password123!',
        fullName: 'Demo User',
        companyId: 1,
      });

      expect(res.status).toBe(201);
      expect(res.body.user.companyId).toBe(1);
    });

    test('POST /auth/register still rejects a company that does not exist with 400', async () => {
      const mockClient = {
        query: jest.fn()
          .mockResolvedValueOnce({ rows: [] }) // BEGIN
          .mockResolvedValueOnce({ rows: [] }) // email exists check
          .mockResolvedValueOnce({ rows: [] }) // selected company missing
          .mockResolvedValueOnce({ rows: [] }), // ROLLBACK
        release: jest.fn(),
      };
      (jest.spyOn(pool, 'connect') as jest.SpyInstance).mockResolvedValueOnce(mockClient);

      const res = await request(app).post('/auth/register').send({
        email: 'someone@gmail.com',
        password: 'Password123!',
        fullName: 'Demo User',
        companyId: 999,
      });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_COMPANY');
      expect(mockClient.query).not.toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO core.users'),
        expect.anything()
      );
    });

    test('POST /auth/refresh revokes all tokens when a revoked token is reused', async () => {
      const refreshToken = jwt.sign(
        { sub: '5', jti: 'reused-raw-token' },
        process.env.JWT_REFRESH_SECRET || 'dev-only-refresh-secret-not-for-production',
        { expiresIn: '7d' }
      );
      const mockClient = {
        query: jest.fn()
          .mockResolvedValueOnce({ rows: [] }) // BEGIN
          .mockResolvedValueOnce({
            rows: [{
              id: 10,
              user_id: 5,
              expires_at: new Date(Date.now() + 600000).toISOString(),
              revoked: true,
              email: 'emp@syscolabs.com',
              full_name: 'Emp',
              role: 'employee',
              company_id: 1,
              corporate_verified: true,
            }],
          }) // SELECT FOR UPDATE
          .mockResolvedValueOnce({ rows: [] }) // revoke all sessions
          .mockResolvedValueOnce({ rows: [] }), // COMMIT
        release: jest.fn(),
      };
      (jest.spyOn(pool, 'connect') as jest.SpyInstance).mockResolvedValueOnce(mockClient);

      const res = await request(app).post('/auth/refresh').send({ refreshToken });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('TOKEN_REUSED');
      expect(mockClient.release).toHaveBeenCalled();
    });

    test('PATCH /auth/me clears phone when phone is explicitly null', async () => {
      const token = signJwtToken({
        sub: '5',
        userId: 5,
        email: 'emp1@syscolabs.com',
        role: 'employee',
        companyId: 1,
        corporateVerified: true,
        verified: true,
      });

      const querySpy = (jest.spyOn(pool, 'query') as jest.SpyInstance)
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({
          rows: [{ id: 5, email: 'emp1@syscolabs.com', full_name: 'Emp One', phone: null }],
        });

      const res = await request(app)
        .patch('/auth/me')
        .set('Authorization', `Bearer ${token}`)
        .send({ phone: null });

      expect(res.status).toBe(200);
      expect(res.body.user.phone).toBeNull();
      expect(querySpy.mock.calls[0][1]).toEqual([null, true, null, null, 5]);
    });

    test('PATCH /auth/me rejects oversized preferences payload over 16KB', async () => {
      const token = signJwtToken({
        sub: '5',
        userId: 5,
        email: 'emp1@syscolabs.com',
        role: 'employee',
        companyId: 1,
        corporateVerified: true,
        verified: true,
      });

      const res = await request(app)
        .patch('/auth/me')
        .set('Authorization', `Bearer ${token}`)
        .send({ preferences: { blob: 'x'.repeat(17000) } });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    test('PATCH /auth/me syncs officeAddress/workHub and upserts safety.safety_preferences', async () => {
      const token = signJwtToken({
        sub: '5',
        userId: 5,
        email: 'emp1@syscolabs.com',
        role: 'employee',
        companyId: 1,
        corporateVerified: true,
        verified: true,
      });

      const querySpy = (jest.spyOn(pool, 'query') as jest.SpyInstance)
        .mockResolvedValueOnce({ rows: [] }) // UPDATE core.users
        .mockResolvedValueOnce({ rows: [] }) // UPSERT safety.safety_preferences
        .mockResolvedValueOnce({
          rows: [
            {
              id: 5,
              email: 'emp1@syscolabs.com',
              full_name: 'Emp One',
              preferences_json: {
                officeAddress: 'Colombo Fort',
                workHub: 'Colombo Fort',
                womenOnly: true,
              },
            },
          ],
        });

      const res = await request(app)
        .patch('/auth/me')
        .set('Authorization', `Bearer ${token}`)
        .send({
          preferences: {
            officeAddress: 'Colombo Fort',
            womenOnly: true,
            emergencyContact: 'safety@syscolabs.com',
          },
        });

      expect(res.status).toBe(200);
      const savedPrefs = JSON.parse(querySpy.mock.calls[0][1][3]);
      expect(savedPrefs.workHub).toBe('Colombo Fort');
      expect(String(querySpy.mock.calls[1][0])).toContain('INSERT INTO safety.safety_preferences');
      expect(querySpy.mock.calls[1][1][1]).toBe(true);
      expect(querySpy.mock.calls[1][1][4]).toBe('safety@syscolabs.com');
    });
  });
});
