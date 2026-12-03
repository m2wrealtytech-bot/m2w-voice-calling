import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import express from 'express';
import bcrypt from 'bcryptjs';
import { createAuthRouter } from '../src/routes/auth.js';

async function withAuthServer({ config, store }, run) {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRouter({ config, store }));
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

function resetConfig(overrides = {}) {
  return {
    isProd: true,
    initialAdminEmail: 'm2wrealtytech@gmail.com',
    adminPasswordResetToken: 'test-admin-reset-token-at-least-32-chars',
    adminPasswordResetExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    adminSetupToken: '',
    disablePublicSetup: true,
    nodeEnv: 'production',
    allowDevAuth: false,
    ...overrides
  };
}

test('one-time admin reset is scoped to configured admin and rejects replay', async () => {
  const passwordHash = await bcrypt.hash('Existing admin password!', 10);
  let user = {
    userId: 'admin-1',
    name: 'M2W Admin',
    email: 'm2wrealtytech@gmail.com',
    role: 'admin',
    passwordHash
  };
  let consumedHash = '';
  const store = {
    getMode: () => 'mongodb',
    countUsers: async () => 1,
    findUserByEmail: async (email) => (email === user.email ? user : null),
    consumeAdminPasswordResetToken: async (hash) => {
      if (consumedHash) return false;
      consumedHash = hash;
      return true;
    },
    updateUser: async (userId, patch) => {
      if (userId !== user.userId) return null;
      user = { ...user, ...patch };
      return user;
    }
  };

  await withAuthServer({ config: resetConfig(), store }, async (baseUrl) => {
    const status = await fetch(`${baseUrl}/api/auth/admin-reset/status`).then((res) => res.json());
    assert.deepEqual(status, { enabled: true, adminEmail: 'm2wrealtytech@gmail.com' });

    const invalid = await fetch(`${baseUrl}/api/auth/admin-reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-password-reset-token': 'wrong-token' },
      body: JSON.stringify({ password: 'New administrator passphrase 2026!' })
    });
    assert.equal(invalid.status, 401);
    assert.equal(consumedHash, '');

    const reset = await fetch(`${baseUrl}/api/auth/admin-reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-password-reset-token': 'test-admin-reset-token-at-least-32-chars' },
      body: JSON.stringify({ password: 'New administrator passphrase 2026!' })
    });
    assert.equal(reset.status, 200);
    assert.deepEqual(await reset.json(), { ok: true });
    assert.equal(await bcrypt.compare('New administrator passphrase 2026!', user.passwordHash), true);

    const replay = await fetch(`${baseUrl}/api/auth/admin-reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-password-reset-token': 'test-admin-reset-token-at-least-32-chars' },
      body: JSON.stringify({ password: 'Another administrator passphrase 2026!' })
    });
    assert.equal(replay.status, 410);
  });
});

test('admin reset is unavailable after its configured expiry', async () => {
  const store = {
    getMode: () => 'mongodb',
    countUsers: async () => 1
  };
  await withAuthServer({
    config: resetConfig({ adminPasswordResetExpiresAt: new Date(Date.now() - 1000).toISOString() }),
    store
  }, async (baseUrl) => {
    const status = await fetch(`${baseUrl}/api/auth/admin-reset/status`).then((res) => res.json());
    assert.deepEqual(status, { enabled: false, adminEmail: '' });
  });
});
