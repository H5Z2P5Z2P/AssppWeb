import fs from 'fs';
import path from 'path';
import {
  createCipheriv,
  createDecipheriv,
  pbkdf2Sync,
  randomBytes,
} from 'crypto';
import { config } from '../config.js';
import type { Account, Cookie } from '../types/index.js';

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
    expiresAt:
      typeof value.expiresAt === 'number' && Number.isFinite(value.expiresAt)
        ? value.expiresAt
        : undefined,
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
    ? value.cookies
        .map((cookie) => normalizeCookie(cookie))
        .filter((cookie): cookie is Cookie => cookie !== null)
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
  return accounts
    .slice()
    .sort((a, b) => a.email.localeCompare(b.email, undefined, {
      sensitivity: 'base',
    }));
}

function normalizeAccounts(value: unknown): Account[] {
  if (!Array.isArray(value)) return [];
  return sortAccounts(value.map((item) => normalizeAccount(item)));
}

function getVaultSecret(): string {
  const explicitSecret = process.env.ACCOUNT_VAULT_KEY?.trim();
  if (explicitSecret) return explicitSecret;

  if (config.accessPassword) return config.accessPassword;

  fs.mkdirSync(config.dataDir, { recursive: true });
  if (fs.existsSync(LOCAL_KEY_FILE)) {
    return fs.readFileSync(LOCAL_KEY_FILE, 'utf-8').trim();
  }

  const generatedSecret = randomBytes(32).toString('base64url');
  fs.writeFileSync(LOCAL_KEY_FILE, `${generatedSecret}\n`, { mode: 0o600 });
  return generatedSecret;
}

function deriveVaultKey(secret: string, salt: Buffer, iterations: number): Buffer {
  return pbkdf2Sync(secret, salt, iterations, KEY_BYTES, 'sha256');
}

function readEncryptedVault(): Account[] {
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

  const salt = Buffer.from(payload.salt, 'base64');
  const iv = Buffer.from(payload.iv, 'base64');
  const tag = Buffer.from(payload.tag, 'base64');
  const ciphertext = Buffer.from(payload.ciphertext, 'base64');
  const key = deriveVaultKey(getVaultSecret(), salt, payload.iterations);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);

  const decrypted = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);

  return normalizeAccounts(JSON.parse(decrypted.toString('utf-8')));
}

function writeEncryptedVault(accounts: Account[]): void {
  fs.mkdirSync(config.dataDir, { recursive: true });

  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = deriveVaultKey(getVaultSecret(), salt, PBKDF2_ITERATIONS);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(sortAccounts(accounts)), 'utf-8');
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

  const tmpFile = `${VAULT_FILE}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(payload, null, 2), { mode: 0o600 });
  fs.renameSync(tmpFile, VAULT_FILE);

  try {
    fs.chmodSync(VAULT_FILE, 0o600);
  } catch {
    // Best effort only. Some filesystems used by containers ignore chmod.
  }
}

function readLegacyAccountsFile(): Account[] {
  if (!fs.existsSync(LEGACY_ACCOUNTS_FILE)) return [];

  const raw = fs.readFileSync(LEGACY_ACCOUNTS_FILE, 'utf-8');
  const parsed = JSON.parse(raw) as unknown;
  return normalizeAccounts(parsed);
}

function migrateLegacyPlaintextFile(): Account[] {
  const accounts = readLegacyAccountsFile();
  writeEncryptedVault(accounts);
  fs.unlinkSync(LEGACY_ACCOUNTS_FILE);
  return accounts;
}

function readAccountsVault(): Account[] {
  if (fs.existsSync(VAULT_FILE)) return readEncryptedVault();
  if (fs.existsSync(LEGACY_ACCOUNTS_FILE)) {
    return migrateLegacyPlaintextFile();
  }
  return [];
}

export function listAccounts(): Account[] {
  return readAccountsVault();
}

export function saveAccount(accountInput: unknown): Account {
  const account = normalizeAccount(accountInput);
  const accounts = listAccounts();
  const next = [
    ...accounts.filter(
      (existing) => existing.email.toLowerCase() !== account.email.toLowerCase(),
    ),
    account,
  ];
  writeEncryptedVault(next);
  return account;
}

export function deleteAccount(email: string): boolean {
  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail) return false;

  const accounts = listAccounts();
  const next = accounts.filter(
    (account) => account.email.toLowerCase() !== normalizedEmail,
  );
  if (next.length === accounts.length) return false;

  writeEncryptedVault(next);
  return true;
}

export function clearAccounts(): void {
  writeEncryptedVault([]);
}
