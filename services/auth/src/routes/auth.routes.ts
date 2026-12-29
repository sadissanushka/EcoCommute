import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { z } from 'zod';
import { pool } from '../db/pool';
import { requireAuth, JwtUserPayload, JWT_SECRET } from '../middleware/auth';

export const authRouter = Router();

function resolveRefreshSecret(): string {
  if (process.env.JWT_REFRESH_SECRET && process.env.JWT_REFRESH_SECRET.trim().length > 0) {
    return process.env.JWT_REFRESH_SECRET;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('FATAL: JWT_REFRESH_SECRET environment variable must be configured in production');
  }
  return 'dev-only-refresh-secret-not-for-production';
}

const JWT_EXPIRES_IN = (process.env.JWT_EXPIRES_IN || '15m') as any;
const JWT_REFRESH_SECRET = resolveRefreshSecret();
const JWT_REFRESH_EXPIRES_IN = (process.env.JWT_REFRESH_EXPIRES_IN || '7d') as any;

const registerSchema = z.object({
  email: z.string().email('Invalid email format'),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  fullName: z.string().min(2, 'Full name must be at least 2 characters'),
  role: z.string().optional().default('employee'),
  gender: z.string().optional(),
  companyId: z.number().int().positive().optional(),
  workCode: z.string().optional(),
  employeeId: z.string().optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const refreshSchema = z.object({
  refreshToken: z.string().min(1),
});

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function generateTokens(user: { id: number; email: string; role: string; company_id: number | null; corporate_verified: boolean }) {
  const payload: JwtUserPayload = {
    sub: user.id.toString(),
    userId: user.id,
    email: user.email,
    role: user.role as any,
    companyId: user.company_id,
    corporateVerified: user.corporate_verified,
    verified: user.corporate_verified,
  };

  const accessToken = jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
  const rawRefreshToken = crypto.randomBytes(40).toString('hex');
  const refreshToken = jwt.sign({ sub: user.id.toString(), jti: rawRefreshToken }, JWT_REFRESH_SECRET, { expiresIn: JWT_REFRESH_EXPIRES_IN });

  return { accessToken, refreshToken, rawRefreshToken };
}

// POST /auth/register
authRouter.post('/register', async (req: Request, res: Response) => {
  const parseResult = registerSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid registration payload',
        details: parseResult.error.flatten().fieldErrors,
      },
    });
    return;
  }

  const { email, password, fullName, role, gender, companyId } = parseResult.data;

  // Security: Public registration is strictly restricted to employees.
  // Prevent privilege escalation to admin, driver, or policymaker.
  if (role && role !== 'employee') {
    res.status(400).json({
      error: {
        code: 'INVALID_ROLE',
        message: 'Public registration is restricted to employee accounts only',
        details: { requestedRole: role, allowedRoles: ['employee'] },
      },
    });
    return;
  }

  const assignedRole = 'employee';

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Check if email already registered
    const existing = await client.query('SELECT id FROM core.users WHERE email = $1', [email.toLowerCase()]);
    if (existing.rows.length > 0) {
      await client.query('ROLLBACK');
      res.status(409).json({
        error: {
          code: 'USER_EXISTS',
          message: 'User with this email is already registered',
          details: { email },
        },
      });
      return;
    }

    // TEMPORARY (demo): any valid email may register, including personal domains such as
    // gmail.com. The company comes from the selected companyId if given, otherwise from a
    // company that owns the email domain, otherwise it stays null. Access to commuter
    // features is still gated by corporate email OTP verification (requireVerified).
    const emailDomain = email.split('@')[1]?.toLowerCase() || '';
    let resolvedCompanyId = companyId || null;
    if (resolvedCompanyId) {
      const compCheck = await client.query('SELECT id FROM core.companies WHERE id = $1', [resolvedCompanyId]);
      if (compCheck.rows.length === 0) {
        await client.query('ROLLBACK');
        res.status(400).json({
          error: {
            code: 'INVALID_COMPANY',
            message: 'The selected company does not exist or is not authorized',
            details: { companyId: resolvedCompanyId },
          },
        });
        return;
      }
    } else {
      const compRes = await client.query(
        `SELECT id FROM core.companies
         WHERE EXISTS (
           SELECT 1 FROM UNNEST(email_domains) AS d WHERE LOWER(d) = $1
         )
         LIMIT 1`,
        [emailDomain]
      );
      if (compRes.rows.length > 0) {
        resolvedCompanyId = compRes.rows[0].id;
      }
    }

    // Insert user into core.users
    const userRes = await client.query(
      `INSERT INTO core.users (company_id, email, full_name, role, gender, corporate_verified)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, company_id, email, full_name, role, corporate_verified, created_at`,
      [resolvedCompanyId, email.toLowerCase(), fullName, assignedRole, gender || null, false]
    );
    const newUser = userRes.rows[0];

    // Hash password and store in auth.credentials
    const saltRounds = 10;
    const passwordHash = await bcrypt.hash(password, saltRounds);

    await client.query(
      `INSERT INTO auth.credentials (user_id, password_hash)
       VALUES ($1, $2)`,
      [newUser.id, passwordHash]
    );

    const { accessToken, refreshToken, rawRefreshToken } = generateTokens(newUser);
    const hashedRefresh = hashToken(rawRefreshToken);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    await client.query(
      `INSERT INTO auth.refresh_tokens (user_id, token_hash, expires_at)
       VALUES ($1, $2, $3)`,
      [newUser.id, hashedRefresh, expiresAt]
    );

    await client.query('COMMIT');

    res.status(201).json({
      user: {
        id: newUser.id,
        email: newUser.email,
        fullName: newUser.full_name,
        role: newUser.role,
        companyId: newUser.company_id,
        corporateVerified: newUser.corporate_verified,
        createdAt: newUser.created_at,
      },
      tokens: {
        accessToken,
        refreshToken,
        tokenType: 'Bearer',
        expiresIn: 900,
      },
    });
  } catch (err: any) {
    await client.query('ROLLBACK');
    console.error('Registration error:', err);
    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Failed to register user',
        details: process.env.NODE_ENV === 'development' ? { error: err.message } : {},
      },
    });
  } finally {
    client.release();
  }
});

// POST /auth/login
authRouter.post('/login', async (req: Request, res: Response) => {
  const parseResult = loginSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid login credentials format',
        details: parseResult.error.flatten().fieldErrors,
      },
    });
    return;
  }

  const { email, password } = parseResult.data;

  try {
    const userRes = await pool.query(
      `SELECT u.id, u.company_id, u.email, u.full_name, u.role, u.corporate_verified,
              c.password_hash, c.failed_attempts, c.locked_until
       FROM core.users u
       JOIN auth.credentials c ON c.user_id = u.id
       WHERE u.email = $1`,
      [email.toLowerCase()]
    );

    if (userRes.rows.length === 0) {
      res.status(401).json({
        error: {
          code: 'INVALID_CREDENTIALS',
          message: 'Invalid email or password',
          details: {},
        },
      });
      return;
    }

    const user = userRes.rows[0];

    // Check account lockout
    if (user.locked_until && new Date(user.locked_until) > new Date()) {
      res.status(429).json({
        error: {
          code: 'ACCOUNT_LOCKED',
          message: 'Account temporarily locked due to too many failed attempts. Try again later.',
          details: { lockedUntil: user.locked_until },
        },
      });
      return;
    }

    const passwordMatch = await bcrypt.compare(password, user.password_hash);
    if (!passwordMatch) {
      await pool.query(
        `UPDATE auth.credentials
         SET failed_attempts = failed_attempts + 1,
             locked_until = CASE
               WHEN failed_attempts + 1 >= 5 THEN NOW() + INTERVAL '15 minutes'
               ELSE locked_until
             END,
             updated_at = now()
         WHERE user_id = $1`,
        [user.id]
      );

      res.status(401).json({
        error: {
          code: 'INVALID_CREDENTIALS',
          message: 'Invalid email or password',
          details: {},
        },
      });
      return;
    }

    // Reset failed attempts & update last login
    await pool.query(
      'UPDATE auth.credentials SET failed_attempts = 0, locked_until = NULL, last_login_at = now(), updated_at = now() WHERE user_id = $1',
      [user.id]
    );

    const { accessToken, refreshToken, rawRefreshToken } = generateTokens(user);
    const hashedRefresh = hashToken(rawRefreshToken);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    await pool.query(
      `INSERT INTO auth.refresh_tokens (user_id, token_hash, expires_at)
       VALUES ($1, $2, $3)`,
      [user.id, hashedRefresh, expiresAt]
    );

    res.status(200).json({
      user: {
        id: user.id,
        email: user.email,
        fullName: user.full_name,
        role: user.role,
        companyId: user.company_id,
        corporateVerified: user.corporate_verified,
      },
      tokens: {
        accessToken,
        refreshToken,
        tokenType: 'Bearer',
        expiresIn: 900,
      },
    });
  } catch (err: any) {
    console.error('Login error:', err);
    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Login failed',
        details: process.env.NODE_ENV === 'development' ? { error: err.message } : {},
      },
    });
  }
});

// POST /auth/refresh
authRouter.post('/refresh', async (req: Request, res: Response) => {
  const parseResult = refreshSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Missing or invalid refreshToken',
        details: parseResult.error.flatten().fieldErrors,
      },
    });
    return;
  }

  const { refreshToken } = parseResult.data;

  let decoded: { sub: string; jti: string };
  try {
    decoded = jwt.verify(refreshToken, JWT_REFRESH_SECRET) as { sub: string; jti: string };
  } catch (err: any) {
    res.status(401).json({
      error: {
        code: 'INVALID_REFRESH_TOKEN',
        message: 'Failed to verify refresh token',
        details: process.env.NODE_ENV === 'production' ? {} : { reason: err.message },
      },
    });
    return;
  }

  const hashed = hashToken(decoded.jti);
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const tokenRes = await client.query(
      `SELECT r.id, r.user_id, r.expires_at, r.revoked,
              u.email, u.full_name, u.role, u.company_id, u.corporate_verified
       FROM auth.refresh_tokens r
       JOIN core.users u ON u.id = r.user_id
       WHERE r.token_hash = $1
       FOR UPDATE OF r`,
      [hashed]
    );

    if (tokenRes.rows.length === 0) {
      await client.query('ROLLBACK');
      res.status(401).json({
        error: {
          code: 'INVALID_REFRESH_TOKEN',
          message: 'Refresh token is expired, revoked, or invalid',
          details: {},
        },
      });
      return;
    }

    const row = tokenRes.rows[0];

    if (row.revoked) {
      // Refresh token reuse detected: revoke all active sessions for this user
      await client.query('UPDATE auth.refresh_tokens SET revoked = true WHERE user_id = $1', [row.user_id]);
      await client.query('COMMIT');
      res.status(401).json({
        error: {
          code: 'TOKEN_REUSED',
          message: 'Refresh token reuse detected; all sessions revoked',
          details: {},
        },
      });
      return;
    }

    if (new Date(row.expires_at) < new Date()) {
      await client.query('ROLLBACK');
      res.status(401).json({
        error: {
          code: 'INVALID_REFRESH_TOKEN',
          message: 'Refresh token is expired, revoked, or invalid',
          details: {},
        },
      });
      return;
    }

    // Revoke old refresh token (atomic rotation)
    await client.query('UPDATE auth.refresh_tokens SET revoked = true WHERE id = $1', [row.id]);

    // Issue new token pair
    const tokens = generateTokens({
      id: row.user_id,
      email: row.email,
      role: row.role,
      company_id: row.company_id,
      corporate_verified: row.corporate_verified,
    });

    const newHashed = hashToken(tokens.rawRefreshToken);
    const newExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    await client.query(
      'INSERT INTO auth.refresh_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)',
      [row.user_id, newHashed, newExpiresAt]
    );

    await client.query('COMMIT');

    res.status(200).json({
      tokens: {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        tokenType: 'Bearer',
        expiresIn: 900,
      },
    });
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Refresh token error:', err);
    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Failed to refresh session',
        details: process.env.NODE_ENV === 'development' ? { error: err.message } : {},
      },
    });
  } finally {
    client.release();
  }
});

// POST /auth/logout
authRouter.post('/logout', async (req: Request, res: Response) => {
  const { refreshToken } = req.body || {};
  if (refreshToken) {
    try {
      const decoded = jwt.verify(refreshToken, JWT_REFRESH_SECRET) as { jti: string };
      const hashed = hashToken(decoded.jti);
      await pool.query('UPDATE auth.refresh_tokens SET revoked = true WHERE token_hash = $1', [hashed]);
    } catch {
      // Ignore invalid token during logout
    }
  }

  res.status(200).json({ success: true, message: 'Logged out successfully' });
});

// GET /auth/me
authRouter.get('/me', requireAuth, async (req: Request, res: Response) => {
  try {
    const userRes = await pool.query(
      `SELECT u.id, u.company_id, c.name AS company_name, u.email, u.full_name,
              u.phone, u.role, u.gender, u.corporate_verified, u.preferences_json, u.created_at
       FROM core.users u
       LEFT JOIN core.companies c ON c.id = u.company_id
       WHERE u.id = $1`,
      [req.user!.userId]
    );

    if (userRes.rows.length === 0) {
      res.status(404).json({
        error: {
          code: 'USER_NOT_FOUND',
          message: 'User profile not found',
          details: {},
        },
      });
      return;
    }

    res.status(200).json({ user: userRes.rows[0] });
  } catch (err: any) {
    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Failed to fetch user profile',
        details: process.env.NODE_ENV === 'development' ? { error: err.message } : {},
      },
    });
  }
});

const updateMeSchema = z.object({
  fullName: z.string().min(2).max(120).optional(),
  phone: z.string().max(40).nullable().optional(),
  preferences: z
    .record(z.any())
    .refine(
      (val) => Buffer.byteLength(JSON.stringify(val), 'utf8') <= 16384,
      'Preferences payload must not exceed 16KB'
    )
    .optional(),
});

// PATCH /auth/me - Update authenticated user's profile and preferences
authRouter.patch('/me', requireAuth, async (req: Request, res: Response) => {
  const parseResult = updateMeSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid profile update payload',
        details: parseResult.error.flatten().fieldErrors,
      },
    });
    return;
  }

  const { fullName, phone, preferences } = parseResult.data;
  const hasPhoneUpdate = phone !== undefined;

  let normalizedPreferences: Record<string, any> | null = null;
  if (preferences && typeof preferences === 'object') {
    normalizedPreferences = { ...preferences };
    // Keep Settings workHub and Commute Preferences officeAddress synchronized
    if (
      typeof normalizedPreferences.officeAddress === 'string' &&
      normalizedPreferences.workHub === undefined
    ) {
      normalizedPreferences.workHub = normalizedPreferences.officeAddress;
    } else if (
      typeof normalizedPreferences.workHub === 'string' &&
      normalizedPreferences.officeAddress === undefined
    ) {
      normalizedPreferences.officeAddress = normalizedPreferences.workHub;
    }
  }

  try {
    await pool.query(
      `UPDATE core.users
       SET full_name = COALESCE($1, full_name),
           phone = CASE WHEN $2::boolean THEN $3 ELSE phone END,
           preferences_json = CASE
             WHEN $4::jsonb IS NOT NULL THEN COALESCE(preferences_json, '{}'::jsonb) || $4::jsonb
             ELSE preferences_json
           END,
           updated_at = NOW()
       WHERE id = $5`,
      [
        fullName ?? null,
        hasPhoneUpdate,
        phone ?? null,
        normalizedPreferences ? JSON.stringify(normalizedPreferences) : null,
        req.user!.userId,
      ]
    );

    // Sync Cross-Module Contract C3 & SOS safety.safety_preferences when relevant keys change
    if (
      normalizedPreferences &&
      (normalizedPreferences.womenOnly !== undefined ||
        normalizedPreferences.emergencyContact !== undefined ||
        normalizedPreferences.emergencyContactName !== undefined ||
        normalizedPreferences.emergencyContactPhone !== undefined ||
        normalizedPreferences.emergencyContactEmail !== undefined)
    ) {
      const rawContact =
        typeof normalizedPreferences.emergencyContact === 'string'
          ? normalizedPreferences.emergencyContact.trim()
          : undefined;
      const inferredEmail =
        typeof normalizedPreferences.emergencyContactEmail === 'string'
          ? normalizedPreferences.emergencyContactEmail.trim() || null
          : rawContact !== undefined
            ? rawContact.includes('@')
              ? rawContact
              : null
            : undefined;
      const inferredPhone =
        typeof normalizedPreferences.emergencyContactPhone === 'string'
          ? normalizedPreferences.emergencyContactPhone.trim() || null
          : rawContact !== undefined
            ? !rawContact.includes('@')
              ? rawContact || null
              : null
            : undefined;
      const contactName =
        typeof normalizedPreferences.emergencyContactName === 'string'
          ? normalizedPreferences.emergencyContactName.trim() || null
          : undefined;
      const womenOnlyFlag =
        typeof normalizedPreferences.womenOnly === 'boolean'
          ? normalizedPreferences.womenOnly
          : undefined;

      try {
        await pool.query(
          `INSERT INTO safety.safety_preferences (
             user_id,
             women_only,
             emergency_contact_name,
             emergency_contact_phone,
             emergency_contact_email,
             updated_at
           )
           VALUES ($1, COALESCE($2, false), $3, $4, $5, NOW())
           ON CONFLICT (user_id) DO UPDATE SET
             women_only = CASE WHEN $2::boolean IS NOT NULL THEN $2 ELSE safety.safety_preferences.women_only END,
             emergency_contact_name = CASE WHEN $6::boolean THEN $3 ELSE safety.safety_preferences.emergency_contact_name END,
             emergency_contact_phone = CASE WHEN $7::boolean THEN $4 ELSE safety.safety_preferences.emergency_contact_phone END,
             emergency_contact_email = CASE WHEN $8::boolean THEN $5 ELSE safety.safety_preferences.emergency_contact_email END,
             updated_at = NOW()`,
          [
            req.user!.userId,
            womenOnlyFlag ?? null,
            contactName ?? null,
            inferredPhone ?? null,
            inferredEmail ?? null,
            contactName !== undefined,
            inferredPhone !== undefined,
            inferredEmail !== undefined,
          ]
        );
      } catch {
        // Non-fatal in standalone test environments without safety schema
      }
    }

    const updatedRes = await pool.query(
      `SELECT u.id, u.company_id, c.name AS company_name, u.email, u.full_name,
              u.phone, u.role, u.gender, u.corporate_verified, u.preferences_json, u.created_at
       FROM core.users u
       LEFT JOIN core.companies c ON c.id = u.company_id
       WHERE u.id = $1`,
      [req.user!.userId]
    );

    res.status(200).json({ user: updatedRes.rows[0] });
  } catch (err: any) {
    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Failed to update user profile',
        details: process.env.NODE_ENV === 'development' ? { error: err.message } : {},
      },
    });
  }
});
