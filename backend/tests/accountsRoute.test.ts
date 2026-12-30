import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createCipheriv, pbkdf2Sync, randomBytes } from 'crypto';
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
  let previousAccessPassword: string | undefined;
  let previousVaultKey: string | undefined;

  beforeEach(() => {
    previousDataDir = process.env.DATA_DIR;
    previousAccessPassword = process.env.ACCESS_PASSWORD;
    previousVaultKey = process.env.ACCOUNT_VAULT_KEY;
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asspp-accounts-test-'));
    process.env.DATA_DIR = dataDir;
    delete process.env.ACCESS_PASSWORD;
    delete process.env.ACCOUNT_VAULT_KEY;
    vi.resetModules();
  });

  afterEach(() => {
    if (previousDataDir === undefined) {
      delete process.env.DATA_DIR;
    } else {
      process.env.DATA_DIR = previousDataDir;
    }
    if (previousAccessPassword === undefined) {
      delete process.env.ACCESS_PASSWORD;
    } else {
      process.env.ACCESS_PASSWORD = previousAccessPassword;
    }
    if (previousVaultKey === undefined) {
      delete process.env.ACCOUNT_VAULT_KEY;
    } else {
      process.env.ACCOUNT_VAULT_KEY = previousVaultKey;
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
    expect(afterDeleteRes.body.map((account: Account) => account.email)).toEqual(['other@example.com']);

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
    expect(fs.readdirSync(dataDir).some((file) => file.startsWith('accounts.json'))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'account-vault.enc'))).toBe(true);
  });

  it('keeps vault readable after ACCESS_PASSWORD changes when ACCOUNT_VAULT_KEY is unset', async () => {
    process.env.ACCESS_PASSWORD = 'initial-password';
    const app = await createApp();

    const saveRes = await request(app).post('/api/accounts').send(mockAccount);
    expect(saveRes.status).toBe(200);

    // 修改访问密码后重新加载模块，验证不会锁死账号库
    process.env.ACCESS_PASSWORD = 'rotated-password';
    vi.resetModules();
    const reloadedApp = await createApp();

    const listRes = await request(reloadedApp).get('/api/accounts');
    expect(listRes.status).toBe(200);
    expect(listRes.body).toHaveLength(1);
    expect(listRes.body[0].email).toBe(mockAccount.email);
  });

  it('migrates legacy vault encrypted with ACCESS_PASSWORD to an independent key file', async () => {
    process.env.ACCESS_PASSWORD = 'legacy-password';
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = pbkdf2Sync('legacy-password', salt, 210_000, 32, 'sha256');
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([
      cipher.update(Buffer.from(JSON.stringify([mockAccount]), 'utf-8')),
      cipher.final(),
    ]);
    fs.writeFileSync(
      path.join(dataDir, 'account-vault.enc'),
      JSON.stringify({
        version: 1,
        kdf: 'pbkdf2-sha256',
        iterations: 210_000,
        salt: salt.toString('base64'),
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        ciphertext: ciphertext.toString('base64'),
      }),
      { mode: 0o600 },
    );

    const app = await createApp();
    const firstRes = await request(app).get('/api/accounts');
    expect(firstRes.status).toBe(200);
    expect(firstRes.body).toHaveLength(1);
    expect(fs.existsSync(path.join(dataDir, '.account-vault-key'))).toBe(true);

    // 迁移完成后再次修改访问密码，仍然可以正常解密
    process.env.ACCESS_PASSWORD = 'new-password-after-migration';
    vi.resetModules();
    const reloadedApp = await createApp();
    const secondRes = await request(reloadedApp).get('/api/accounts');
    expect(secondRes.status).toBe(200);
    expect(secondRes.body).toHaveLength(1);
    expect(secondRes.body[0].email).toBe(mockAccount.email);
  });
});
