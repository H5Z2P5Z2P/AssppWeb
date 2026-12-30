import fs from 'fs';
import path from 'path';
import { createCipheriv, createDecipheriv, pbkdf2, randomBytes } from 'crypto';
import { promisify } from 'util';
import { config } from '../config.js';
import type { Account, Cookie } from '../types/index.js';

const pbkdf2Async = promisify(pbkdf2);

const VAULT_FILE = path.join(config.dataDir, 'account-vault.enc');
const LEGACY_ACCOUNTS_FILE = path.join(config.dataDir, 'accounts.json');
const LOCAL_KEY_FILE = path.join(config.dataDir, '.account-vault-key');
const VAULT_VERSION = 1;
const PBKDF2_ITERATIONS = 210_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const KEY_BYTES = 32;

interface AccountVaultPayload {
  version: number;
  kdf: 'pbkdf2-sha256';
  iterations: number;
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

// 内存缓存已解密的账号列表，避免每次请求都重复执行高开销的 PBKDF2 派生
let cachedAccounts: Account[] | null = null;
// 串行化初始化与写入操作，防止并发请求覆盖彼此的变更
let operationQueue: Promise<void> = Promise.resolve();

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = operationQueue.then(operation, operation);
  operationQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function normalizeCookie(value: unknown): Cookie | null {
  if (!isRecord(value)) return null;

  const name = readString(value.name);
  const cookieValue = readString(value.value);
  if (!name) return null;

  return {
    name,
    value: cookieValue,
    path: readString(value.path) || '/',
    domain: readString(value.domain) || undefined,
    expiresAt: typeof value.expiresAt === 'number' && Number.isFinite(value.expiresAt) ? value.expiresAt : undefined,
    httpOnly: Boolean(value.httpOnly),
    secure: Boolean(value.secure),
  };
}

function normalizeAccount(value: unknown): Account {
  if (!isRecord(value)) {
    throw new Error('Account must be an object');
  }

  const email = readString(value.email).trim();
  if (!email) {
    throw new Error('Account email is required');
  }

  const cookies = Array.isArray(value.cookies)
    ? value.cookies.map((cookie) => normalizeCookie(cookie)).filter((cookie): cookie is Cookie => cookie !== null)
    : [];

  return {
    email,
    password: readString(value.password),
    appleId: readString(value.appleId) || email,
    store: readString(value.store),
    firstName: readString(value.firstName),
    lastName: readString(value.lastName),
    passwordToken: readString(value.passwordToken),
    directoryServicesIdentifier: readString(value.directoryServicesIdentifier),
    cookies,
    deviceIdentifier: readString(value.deviceIdentifier),
    pod: readString(value.pod) || undefined,
  };
}

function sortAccounts(accounts: Account[]): Account[] {
  return accounts.slice().sort((a, b) =>
    a.email.localeCompare(b.email, undefined, {
      sensitivity: 'base',
    }),
  );
}

function normalizeAccounts(value: unknown): Account[] {
  if (!Array.isArray(value)) return [];
  return sortAccounts(value.map((item) => normalizeAccount(item)));
}

/**
 * 获取独立于 ACCESS_PASSWORD 的静态存储加密密钥，避免修改访问密码导致账号库无法解密。
 */
function getPrimaryVaultSecret(): string {
  const explicitSecret = process.env.ACCOUNT_VAULT_KEY?.trim();
  if (explicitSecret) return explicitSecret;

  fs.mkdirSync(config.dataDir, { recursive: true });
  if (fs.existsSync(LOCAL_KEY_FILE)) {
    const existing = fs.readFileSync(LOCAL_KEY_FILE, 'utf-8').trim();
    if (existing) return existing;
  }

  const generatedSecret = randomBytes(32).toString('base64url');
  fs.writeFileSync(LOCAL_KEY_FILE, `${generatedSecret}\n`, { mode: 0o600 });
  return generatedSecret;
}

async function deriveVaultKey(secret: string, salt: Buffer, iterations: number): Promise<Buffer> {
  return pbkdf2Async(secret, salt, iterations, KEY_BYTES, 'sha256');
}

async function decryptVaultPayload(payload: AccountVaultPayload, secret: string): Promise<Account[]> {
  const salt = Buffer.from(payload.salt, 'base64');
  const iv = Buffer.from(payload.iv, 'base64');
  const tag = Buffer.from(payload.tag, 'base64');
  const ciphertext = Buffer.from(payload.ciphertext, 'base64');
  const key = await deriveVaultKey(secret, salt, payload.iterations);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);

  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return normalizeAccounts(JSON.parse(decrypted.toString('utf-8')));
}

async function readEncryptedVault(): Promise<Account[]> {
  if (!fs.existsSync(VAULT_FILE)) return [];

  const raw = fs.readFileSync(VAULT_FILE, 'utf-8').trim();
  if (!raw) return [];

  const payload = JSON.parse(raw) as AccountVaultPayload;
  if (
    payload.version !== VAULT_VERSION ||
    payload.kdf !== 'pbkdf2-sha256' ||
    typeof payload.iterations !== 'number' ||
    typeof payload.salt !== 'string' ||
    typeof payload.iv !== 'string' ||
    typeof payload.tag !== 'string' ||
    typeof payload.ciphertext !== 'string'
  ) {
    throw new Error('Unsupported account vault format');
  }

  const primarySecret = getPrimaryVaultSecret();
  try {
    return await decryptVaultPayload(payload, primarySecret);
  } catch (primaryError) {
    // 兼容旧版本：若未显式配置 ACCOUNT_VAULT_KEY，尝试用 ACCESS_PASSWORD 解密并无缝迁移到独立密钥
    const hasExplicitKey = Boolean(process.env.ACCOUNT_VAULT_KEY?.trim());
    if (!hasExplicitKey && config.accessPassword && config.accessPassword !== primarySecret) {
      try {
        const accounts = await decryptVaultPayload(payload, config.accessPassword);
        await writeEncryptedVault(accounts, primarySecret);
        console.info('[Accounts] Migrated account vault from ACCESS_PASSWORD to independent vault key');
        return accounts;
      } catch {
        // 回退解密也失败时抛出主错误
      }
    }
    throw primaryError;
  }
}

async function writeEncryptedVault(accounts: Account[], secret = getPrimaryVaultSecret()): Promise<Account[]> {
  fs.mkdirSync(config.dataDir, { recursive: true });

  const sorted = sortAccounts(accounts);
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = await deriveVaultKey(secret, salt, PBKDF2_ITERATIONS);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(sorted), 'utf-8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const payload: AccountVaultPayload = {
    version: VAULT_VERSION,
    kdf: 'pbkdf2-sha256',
    iterations: PBKDF2_ITERATIONS,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };

  const tmpFile = `${VAULT_FILE}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(payload, null, 2), { mode: 0o600 });
  fs.renameSync(tmpFile, VAULT_FILE);

  try {
    fs.chmodSync(VAULT_FILE, 0o600);
  } catch {
    // Best effort only. Some filesystems used by containers ignore chmod.
  }

  return sorted;
}

function readLegacyAccountsFile(): Account[] {
  if (!fs.existsSync(LEGACY_ACCOUNTS_FILE)) return [];

  const raw = fs.readFileSync(LEGACY_ACCOUNTS_FILE, 'utf-8');
  const parsed = JSON.parse(raw) as unknown;
  return normalizeAccounts(parsed);
}

async function migrateLegacyPlaintextFile(): Promise<Account[]> {
  const accounts = readLegacyAccountsFile();
  const sorted = await writeEncryptedVault(accounts);
  fs.unlinkSync(LEGACY_ACCOUNTS_FILE);
  return sorted;
}

async function readAccountsVault(): Promise<Account[]> {
  if (fs.existsSync(VAULT_FILE)) return readEncryptedVault();
  if (fs.existsSync(LEGACY_ACCOUNTS_FILE)) {
    return migrateLegacyPlaintextFile();
  }
  return [];
}

async function ensureAccountsLoaded(): Promise<Account[]> {
  if (cachedAccounts === null) {
    cachedAccounts = await readAccountsVault();
  }
  return cachedAccounts;
}

export async function listAccounts(): Promise<Account[]> {
  if (cachedAccounts !== null) {
    return cachedAccounts.slice();
  }
  return enqueue(async () => (await ensureAccountsLoaded()).slice());
}

export async function saveAccount(accountInput: unknown): Promise<Account> {
  const account = normalizeAccount(accountInput);
  return enqueue(async () => {
    const accounts = await ensureAccountsLoaded();
    const next = [
      ...accounts.filter((existing) => existing.email.toLowerCase() !== account.email.toLowerCase()),
      account,
    ];
    cachedAccounts = await writeEncryptedVault(next);
    return account;
  });
}

export async function deleteAccount(email: string): Promise<boolean> {
  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail) return false;

  return enqueue(async () => {
    const accounts = await ensureAccountsLoaded();
    const next = accounts.filter((account) => account.email.toLowerCase() !== normalizedEmail);
    if (next.length === accounts.length) return false;

    cachedAccounts = await writeEncryptedVault(next);
    return true;
  });
}

export async function clearAccounts(): Promise<void> {
  await enqueue(async () => {
    cachedAccounts = await writeEncryptedVault([]);
  });
}
