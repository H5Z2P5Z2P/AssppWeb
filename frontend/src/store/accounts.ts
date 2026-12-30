import { create } from 'zustand';
import { openDB, type IDBPDatabase } from 'idb';
import * as accountsApi from '../api/accounts';
import { useToastStore } from './toast';
import type { Account } from '../types';

const DB_NAME = 'asspp-accounts';
const STORE_NAME = 'accounts';
const MIGRATION_KEY = 'asspp-server-accounts-migrated';
const LEGACY_DB_DELETED_KEY = 'asspp-legacy-accounts-db-deleted';

let dbPromise: Promise<IDBPDatabase> | null = null;
// 防止多个页面/组件同时挂载时并发触发重复拉取与重复迁移
let inFlightLoad: Promise<void> | null = null;

function getDB(): Promise<IDBPDatabase> {
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, 1, {
      upgrade(db) {
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'email' });
        }
      },
    });
  }
  return dbPromise;
}

function extractErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) {
    try {
      const parsed = JSON.parse(err.message) as { error?: unknown };
      if (typeof parsed.error === 'string' && parsed.error) return parsed.error;
    } catch {
      // 响应体不是 JSON 时直接使用原始错误信息
    }
    return err.message;
  }
  return 'Failed to load accounts';
}

interface AccountsState {
  accounts: Account[];
  loading: boolean;
  error: string | null;
  loadAccounts: () => Promise<void>;
  addAccount: (account: Account) => Promise<void>;
  removeAccount: (email: string) => Promise<void>;
  updateAccount: (account: Account) => Promise<void>;
  clearAccounts: () => Promise<void>;
}

export const useAccountsStore = create<AccountsState>((set, get) => ({
  accounts: [],
  loading: true,
  error: null,

  loadAccounts: async () => {
    if (inFlightLoad) return inFlightLoad;

    const run = (async () => {
      // 已有缓存账号时静默刷新，避免切换页面闪烁加载状态
      if (get().accounts.length === 0) {
        set({ loading: true, error: null });
      } else {
        set({ error: null });
      }

      try {
        let accounts = await accountsApi.fetchAccounts();
        accounts = await migrateLegacyAccounts(accounts);
        set({ accounts, loading: false, error: null });
      } catch (err) {
        const message = extractErrorMessage(err);
        set({ loading: false, error: message });
        useToastStore.getState().addToast(message, 'error');
      } finally {
        inFlightLoad = null;
      }
    })();

    inFlightLoad = run;
    return run;
  },

  addAccount: async (account: Account) => {
    const saved = await accountsApi.saveAccount(account);
    set({
      accounts: [...get().accounts.filter((a) => a.email.toLowerCase() !== saved.email.toLowerCase()), saved],
      error: null,
    });
  },

  removeAccount: async (email: string) => {
    await accountsApi.deleteAccount(email);
    set({
      accounts: get().accounts.filter((a) => a.email.toLowerCase() !== email.toLowerCase()),
    });
  },

  updateAccount: async (account: Account) => {
    const saved = await accountsApi.saveAccount(account);
    set({
      accounts: get().accounts.map((a) => (a.email.toLowerCase() === saved.email.toLowerCase() ? saved : a)),
    });
  },

  clearAccounts: async () => {
    await accountsApi.clearAccounts();
    set({ accounts: [], error: null });
  },
}));

export function markLegacyAccountsMigrated(): void {
  localStorage.setItem(MIGRATION_KEY, 'true');
}

export async function deleteLegacyAccountsDatabase(): Promise<void> {
  const db = dbPromise ? await dbPromise.catch(() => null) : null;
  db?.close();
  dbPromise = null;

  const deleted = await new Promise<boolean>((resolve) => {
    if (!globalThis.indexedDB) {
      resolve(false);
      return;
    }

    const request = globalThis.indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolve(true);
    request.onerror = () => resolve(false);
    request.onblocked = () => resolve(false);
  });
  if (deleted) localStorage.setItem(LEGACY_DB_DELETED_KEY, 'true');
}

async function migrateLegacyAccounts(serverAccounts: Account[]) {
  if (localStorage.getItem(MIGRATION_KEY) === 'true') {
    await ensureLegacyAccountsDatabaseDeleted();
    return serverAccounts;
  }

  let legacyAccounts: Account[];
  try {
    legacyAccounts = await readLegacyAccounts();
  } catch {
    return serverAccounts;
  }

  if (legacyAccounts.length === 0) {
    localStorage.setItem(MIGRATION_KEY, 'true');
    await deleteLegacyAccountsDatabase();
    return serverAccounts;
  }

  const knownEmails = new Set(serverAccounts.map((account) => account.email.toLowerCase()));
  const merged = [...serverAccounts];

  for (const legacyAccount of legacyAccounts) {
    if (knownEmails.has(legacyAccount.email.toLowerCase())) continue;

    const saved = await accountsApi.saveAccount(legacyAccount);
    knownEmails.add(saved.email.toLowerCase());
    merged.push(saved);
  }

  localStorage.setItem(MIGRATION_KEY, 'true');
  await deleteLegacyAccountsDatabase();
  return merged;
}

async function ensureLegacyAccountsDatabaseDeleted(): Promise<void> {
  if (localStorage.getItem(LEGACY_DB_DELETED_KEY) === 'true') return;
  await deleteLegacyAccountsDatabase();
}

async function readLegacyAccounts(): Promise<Account[]> {
  const db = await getDB();
  const accounts = await db.getAll(STORE_NAME);
  return accounts.filter(isAccount);
}

function isAccount(value: unknown): value is Account {
  return (
    !!value &&
    typeof value === 'object' &&
    'email' in value &&
    typeof value.email === 'string' &&
    value.email.length > 0
  );
}
