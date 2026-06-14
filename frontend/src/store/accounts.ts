import { create } from 'zustand';
import { openDB, type IDBPDatabase } from 'idb';
import * as accountsApi from '../api/accounts';
import type { Account } from '../types';

const DB_NAME = 'asspp-accounts';
const STORE_NAME = 'accounts';
const MIGRATION_KEY = 'asspp-server-accounts-migrated';
const LEGACY_DB_DELETED_KEY = 'asspp-legacy-accounts-db-deleted';

let dbPromise: Promise<IDBPDatabase> | null = null;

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

interface AccountsState {
  accounts: Account[];
  loading: boolean;
  loadAccounts: () => Promise<void>;
  addAccount: (account: Account) => Promise<void>;
  removeAccount: (email: string) => Promise<void>;
  updateAccount: (account: Account) => Promise<void>;
  clearAccounts: () => Promise<void>;
}

export const useAccountsStore = create<AccountsState>((set, get) => ({
  accounts: [],
  loading: true,

  loadAccounts: async () => {
    set({ loading: true });
    try {
      let accounts = await accountsApi.fetchAccounts();
      accounts = await migrateLegacyAccounts(accounts);
      set({ accounts, loading: false });
    } catch {
      set({ loading: false });
    }
  },

  addAccount: async (account: Account) => {
    const saved = await accountsApi.saveAccount(account);
    set({
      accounts: [
        ...get().accounts.filter(
          (a) => a.email.toLowerCase() !== saved.email.toLowerCase(),
        ),
        saved,
      ],
    });
  },

  removeAccount: async (email: string) => {
    await accountsApi.deleteAccount(email);
    set({
      accounts: get().accounts.filter(
        (a) => a.email.toLowerCase() !== email.toLowerCase(),
      ),
    });
  },

  updateAccount: async (account: Account) => {
    const saved = await accountsApi.saveAccount(account);
    set({
      accounts: get().accounts.map((a) =>
        a.email.toLowerCase() === saved.email.toLowerCase() ? saved : a,
      ),
    });
  },

  clearAccounts: async () => {
    await accountsApi.clearAccounts();
    set({ accounts: [] });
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

  const knownEmails = new Set(
    serverAccounts.map((account) => account.email.toLowerCase()),
  );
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
