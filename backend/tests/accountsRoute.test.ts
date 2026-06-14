import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Account } from '../src/types/index.js';

const mockAccount: Account = {
  email: 'test@example.com',
  password: 'secret',
  appleId: 'test@example.com',
  store: '143441',
  firstName: 'Test',
  lastName: 'User',
  passwordToken: 'token123',
  directoryServicesIdentifier: 'dsid123',
  cookies: [],
  deviceIdentifier: 'abcdef123456',
};

describe('Accounts Route', () => {
  let dataDir: string;
  let previousDataDir: string | undefined;

  beforeEach(() => {
    previousDataDir = process.env.DATA_DIR;
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asspp-accounts-test-'));
    process.env.DATA_DIR = dataDir;
    vi.resetModules();
  });

  afterEach(() => {
    if (previousDataDir === undefined) {
      delete process.env.DATA_DIR;
    } else {
      process.env.DATA_DIR = previousDataDir;
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  async function createApp() {
    const { default: accountRoutes } = await import('../src/routes/accounts.js');
    const app = express();
    app.use(express.json({ limit: '50mb' }));
    app.use('/api', accountRoutes);
    return app;
  }

  it('stores accounts on the server and reloads them from disk', async () => {
    const app = await createApp();

    const createRes = await request(app).post('/api/accounts').send(mockAccount);
    expect(createRes.status).toBe(200);
    expect(createRes.body.email).toBe(mockAccount.email);

    const listRes = await request(app).get('/api/accounts');
    expect(listRes.status).toBe(200);
    expect(listRes.body).toHaveLength(1);
    expect(listRes.body[0]).toMatchObject({
      email: mockAccount.email,
      passwordToken: mockAccount.passwordToken,
      deviceIdentifier: mockAccount.deviceIdentifier,
    });

    const vaultPath = path.join(dataDir, 'account-vault.enc');
    const plaintextPath = path.join(dataDir, 'accounts.json');
    expect(fs.existsSync(vaultPath)).toBe(true);
    expect(fs.existsSync(plaintextPath)).toBe(false);

    const vaultContent = fs.readFileSync(vaultPath, 'utf-8');
    expect(vaultContent).not.toContain(mockAccount.email);
    expect(vaultContent).not.toContain(mockAccount.password);
    expect(vaultContent).not.toContain(mockAccount.passwordToken);
    expect(vaultContent).not.toContain(mockAccount.directoryServicesIdentifier);

    vi.resetModules();
    const reloadedApp = await createApp();
    const reloadedRes = await request(reloadedApp).get('/api/accounts');
    expect(reloadedRes.status).toBe(200);
    expect(reloadedRes.body).toHaveLength(1);
    expect(reloadedRes.body[0].email).toBe(mockAccount.email);
  });

  it('replaces accounts with the same email', async () => {
    const app = await createApp();

    await request(app).post('/api/accounts').send(mockAccount);
    await request(app)
      .post('/api/accounts')
      .send({ ...mockAccount, firstName: 'Updated' });

    const res = await request(app).get('/api/accounts');
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0].firstName).toBe('Updated');
  });

  it('deletes single accounts and clears all accounts', async () => {
    const app = await createApp();

    await request(app).post('/api/accounts').send(mockAccount);
    await request(app)
      .post('/api/accounts')
      .send({ ...mockAccount, email: 'other@example.com' });

    const deleteRes = await request(app).delete('/api/accounts/test%40example.com');
    expect(deleteRes.status).toBe(204);

    const afterDeleteRes = await request(app).get('/api/accounts');
    expect(afterDeleteRes.body.map((account: Account) => account.email)).toEqual([
      'other@example.com',
    ]);

    const clearRes = await request(app).delete('/api/accounts');
    expect(clearRes.status).toBe(204);

    const afterClearRes = await request(app).get('/api/accounts');
    expect(afterClearRes.body).toEqual([]);
  });

  it('rejects invalid account payloads', async () => {
    const app = await createApp();

    const res = await request(app).post('/api/accounts').send({ email: '' });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('email');
  });

  it('returns 500 when the encrypted vault cannot be decrypted', async () => {
    fs.writeFileSync(
      path.join(dataDir, 'account-vault.enc'),
      JSON.stringify({
        version: 1,
        kdf: 'pbkdf2-sha256',
        iterations: 210000,
        salt: Buffer.alloc(16).toString('base64'),
        iv: Buffer.alloc(12).toString('base64'),
        tag: Buffer.alloc(16).toString('base64'),
        ciphertext: Buffer.from('broken').toString('base64'),
      }),
      { mode: 0o600 },
    );
    const app = await createApp();

    const res = await request(app).get('/api/accounts');

    expect(res.status).toBe(500);
    expect(res.body.error).toContain('vault');
  });

  it('migrates legacy plaintext accounts without leaving plaintext files', async () => {
    const plaintextPath = path.join(dataDir, 'accounts.json');
    fs.writeFileSync(plaintextPath, JSON.stringify([mockAccount], null, 2), {
      mode: 0o600,
    });
    const app = await createApp();

    const res = await request(app).get('/api/accounts');

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(fs.existsSync(plaintextPath)).toBe(false);
    expect(
      fs
        .readdirSync(dataDir)
        .some((file) => file.startsWith('accounts.json')),
    ).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'account-vault.enc'))).toBe(true);
  });
});
