import { Router } from 'express';
import bcrypt from 'bcryptjs';
import crypto, { randomUUID } from 'node:crypto';
import { rateLimit } from 'express-rate-limit';
import { requireAuth, requireRole, signAuthToken, validateZod } from '../middleware/auth.js';
import { adminPasswordResetSchema, createUserSchema, loginAuthSchema, setupAuthSchema, updateUserSchema } from '../validation/schemas.js';

function timingSafeMatch(a = '', b = '') {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (!bufA.length || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function createAuthRouter({ config, store }) {
  const router = Router();
  const authRateLimiter = rateLimit({
    windowMs: 15 * 60_000,
    limit: 30,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Too many authentication attempts. Please wait a few minutes and try again.', code: 'AUTH_RATE_LIMITED' }
  });
  const adminPasswordResetLimiter = rateLimit({
    windowMs: 15 * 60_000,
    limit: 5,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Too many reset attempts. Please wait and try again.', code: 'ADMIN_RESET_RATE_LIMITED' }
  });
  const getAdminResetAvailability = () => {
    const expiresAt = Date.parse(config.adminPasswordResetExpiresAt || '');
    return Boolean(
      config.isProd &&
      String(config.adminPasswordResetToken || '').length >= 32 &&
      config.initialAdminEmail &&
      Number.isFinite(expiresAt) &&
      expiresAt > Date.now()
    );
  };

  router.get('/status', async (_req, res) => {
    const userCount = await store.countUsers();
    res.json({
      hasUsers: userCount > 0,
      allowDevAuth: Boolean(config.allowDevAuth),
      allowPublicSetup: !config.disablePublicSetup,
      setupRequiresToken: Boolean(config.isProd && config.adminSetupToken),
      mode: config.nodeEnv
    });
  });

  router.get('/admin-reset/status', (_req, res) => {
    const enabled = getAdminResetAvailability();
    return res.json({ enabled, adminEmail: enabled ? config.initialAdminEmail : '' });
  });

  router.post('/admin-reset', adminPasswordResetLimiter, validateZod(adminPasswordResetSchema), async (req, res) => {
    if (!getAdminResetAvailability()) {
      return res.status(410).json({ error: 'This one-time administrator reset has expired or is unavailable.' });
    }
    if (store.getMode?.() !== 'mongodb') {
      return res.status(503).json({ error: 'Administrator password reset requires the verified production database.' });
    }

    const providedToken = String(req.headers['x-admin-password-reset-token'] || '').trim();
    if (!timingSafeMatch(providedToken, config.adminPasswordResetToken)) {
      return res.status(401).json({ error: 'This one-time reset link is invalid or expired.' });
    }

    const email = String(config.initialAdminEmail || '').trim().toLowerCase();
    const user = await store.findUserByEmail(email);
    if (!user || user.role !== 'admin') {
      return res.status(404).json({ error: 'The configured administrator account was not found.' });
    }
    if (await bcrypt.compare(req.validated.password, user.passwordHash)) {
      return res.status(400).json({ error: 'Choose a new password that has not been used for this account.' });
    }

    const tokenHash = crypto.createHash('sha256').update(config.adminPasswordResetToken).digest('hex');
    const consumed = await store.consumeAdminPasswordResetToken(tokenHash);
    if (!consumed) {
      return res.status(410).json({ error: 'This one-time administrator reset has already been used.' });
    }

    const passwordHash = await bcrypt.hash(req.validated.password, 12);
    const updated = await store.updateUser(user.userId, { passwordHash });
    if (!updated) return res.status(500).json({ error: 'The administrator password could not be updated.' });
    return res.json({ ok: true });
  });

  router.post('/setup', authRateLimiter, validateZod(setupAuthSchema), async (req, res) => {
    if (config.disablePublicSetup) {
      return res.status(403).json({
        error: 'Public initial admin registration is disabled in this environment. Sign in with your provisioned administrator account.',
        code: 'PUBLIC_SETUP_DISABLED'
      });
    }
    if (config.isProd && config.adminSetupToken) {
      const providedToken = String(req.headers['x-admin-setup-token'] || req.validated.setupToken || '').trim();
      if (!timingSafeMatch(providedToken, config.adminSetupToken)) {
        return res.status(403).json({
          error: 'Valid administrator setup token is required to initialize the production account.',
          code: 'SETUP_TOKEN_REQUIRED'
        });
      }
    }
    const existingCount = await store.countUsers();
    if (existingCount > 0) {
      return res.status(409).json({ error: 'Initial admin account already exists. Please sign in.' });
    }
    const { name, email, password } = req.validated;
    const passwordHash = await bcrypt.hash(password, 10);
    const user = await store.createUser({
      userId: `usr-${randomUUID().slice(0, 8)}`,
      name,
      email: email.toLowerCase(),
      role: 'admin',
      passwordHash
    });
    const token = signAuthToken(user, config);
    return res.status(201).json({
      token,
      user: { userId: user.userId, name: user.name, email: user.email, role: user.role }
    });
  });

  router.post('/login', authRateLimiter, validateZod(loginAuthSchema), async (req, res) => {
    const { email, password } = req.validated;
    const user = await store.findUserByEmail(email);
    if (!user) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }
    const ok = await bcrypt.compare(password, user.passwordHash);
    if (!ok) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }
    const token = signAuthToken(user, config);
    return res.json({
      token,
      user: { userId: user.userId, name: user.name, email: user.email, role: user.role }
    });
  });

  router.post('/dev-session', authRateLimiter, async (_req, res) => {
    if (!config.allowDevAuth) {
      return res.status(403).json({ error: 'Local dev shortcut is disabled outside development mode.' });
    }
    const devUser = {
      userId: 'usr-local-dev',
      name: 'M2W Local Admin',
      email: 'local-dev@m2w.invalid',
      role: 'admin'
    };
    const token = signAuthToken(devUser, config);
    return res.json({ token, user: devUser, devMode: true });
  });

  router.get('/me', requireAuth(config), (req, res) => {
    res.json({ user: req.user });
  });

  // Team Management (Technical Administrator only)
  const sanitizeUser = (u) => ({
    userId: u.userId,
    name: u.name,
    email: u.email,
    role: u.role,
    createdAt: u.createdAt || '',
    updatedAt: u.updatedAt || ''
  });

  router.get('/users', requireAuth(config), requireRole('admin'), async (_req, res) => {
    const users = await store.listUsers();
    res.json({ users: users.map(sanitizeUser) });
  });

  router.post('/users', requireAuth(config), requireRole('admin'), validateZod(createUserSchema), async (req, res) => {
    const { name, email, password, role } = req.validated;
    const existing = await store.findUserByEmail(email);
    if (existing) {
      return res.status(409).json({ error: 'A team member with this email already exists.' });
    }
    const passwordHash = await bcrypt.hash(password, 10);
    const created = await store.createUser({
      userId: `usr-${randomUUID().slice(0, 8)}`,
      name,
      email: email.toLowerCase(),
      role,
      passwordHash
    });
    return res.status(201).json({ user: sanitizeUser(created) });
  });

  router.patch('/users/:userId', requireAuth(config), requireRole('admin'), validateZod(updateUserSchema), async (req, res) => {
    const patch = {};
    if (req.validated.name !== undefined) patch.name = req.validated.name;
    if (req.validated.role !== undefined) patch.role = req.validated.role;
    if (req.validated.password) {
      patch.passwordHash = await bcrypt.hash(req.validated.password, 10);
    }
    const updated = await store.updateUser(req.params.userId, patch);
    if (!updated) return res.status(404).json({ error: 'Team member not found.' });
    return res.json({ user: sanitizeUser(updated) });
  });

  return router;
}

