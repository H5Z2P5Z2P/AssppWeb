import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { openDB } from 'idb';
import { deleteLegacyAccountsDatabase, useAccountsStore } from '../../src/store/accounts';
import { useToastStore } from '../../src/store/toast';
import type { Account } from '../../src/types';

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

describe('store/accounts', () => {
  let serverAccounts: Account[];
  beforeEach(async () => {
    await deleteLegacyAccountsDatabase();
    serverAccounts = [];
    localStorage.clear();
    localStorage.setItem('asspp-server-accounts-migrated', 'true');
    useAccountsStore.setState({ accounts: [], loading: false, error: null });
    useToastStore.setState({ toasts: [] });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = String(input);
        const method = init?.method ?? 'GET';

        if (path === '/api/accounts' && method === 'GET') {
          return response(serverAccounts);
        }

        if (path === '/api/accounts' && method === 'POST') {
          const account = JSON.parse(String(init?.body)) as Account;
          serverAccounts = [
            ...serverAccounts.filter((item) => item.email.toLowerCase() !== account.email.toLowerCase()),
            account,
          ];
          return response(account);
        }

        if (path === '/api/accounts' && method === 'DELETE') {
          serverAccounts = [];
          return response({}, 204);
        }

        if (path.startsWith('/api/accounts/') && method === 'DELETE') {
          const email = decodeURIComponent(path.slice('/api/accounts/'.length));
          const before = serverAccounts.length;
          serverAccounts = serverAccounts.filter((item) => item.email.toLowerCase() !== email.toLowerCase());
          return response({}, before === serverAccounts.length ? 404 : 204);
        }

        return response('Not found', 404);
      }),
    );
  });

  afterEach(async () => {
    await deleteLegacyAccountsDatabase();
    vi.unstubAllGlobals();
  });

  it('should start with empty accounts', async () => {
    await useAccountsStore.getState().loadAccounts();
    expect(useAccountsStore.getState().accounts).toHaveLength(0);
  });

  it('should add an account', async () => {
    await useAccountsStore.getState().addAccount(mockAccount);
    const accounts = useAccountsStore.getState().accounts;
    expect(accounts).toHaveLength(1);
    expect(accounts[0].email).toBe('test@example.com');
    expect(accounts[0].firstName).toBe('Test');
  });

  it('should persist account to the server and reload', async () => {
    await useAccountsStore.getState().addAccount(mockAccount);
    useAccountsStore.setState({ accounts: [], loading: false });
    await useAccountsStore.getState().loadAccounts();
    const accounts = useAccountsStore.getState().accounts;
    expect(accounts.find((a) => a.email === 'test@example.com')).toBeDefined();
  });

  it('should remove an account', async () => {
    await useAccountsStore.getState().addAccount(mockAccount);
    expect(useAccountsStore.getState().accounts).toHaveLength(1);

    await useAccountsStore.getState().removeAccount('test@example.com');
    expect(useAccountsStore.getState().accounts).toHaveLength(0);
  });

  it('should update an account', async () => {
    await useAccountsStore.getState().addAccount(mockAccount);

    const updated = {
      ...mockAccount,
      firstName: 'Updated',
      passwordToken: 'newtoken',
    };
    await useAccountsStore.getState().updateAccount(updated);

    const accounts = useAccountsStore.getState().accounts;
    expect(accounts[0].firstName).toBe('Updated');
    expect(accounts[0].passwordToken).toBe('newtoken');
  });

  it('should handle multiple accounts', async () => {
    await useAccountsStore.getState().addAccount(mockAccount);
    await useAccountsStore.getState().addAccount({
      ...mockAccount,
      email: 'other@example.com',
      firstName: 'Other',
    });

    expect(useAccountsStore.getState().accounts).toHaveLength(2);
  });

  it('should replace account with same email on add', async () => {
    await useAccountsStore.getState().addAccount(mockAccount);
    await useAccountsStore.getState().addAccount({
      ...mockAccount,
      firstName: 'Replaced',
    });

    const accounts = useAccountsStore.getState().accounts;
    expect(accounts).toHaveLength(1);
    expect(accounts[0].firstName).toBe('Replaced');
  });

  it('should clear accounts on the server', async () => {
    await useAccountsStore.getState().addAccount(mockAccount);
    expect(useAccountsStore.getState().accounts).toHaveLength(1);

    await useAccountsStore.getState().clearAccounts();

    expect(useAccountsStore.getState().accounts).toHaveLength(0);
    await useAccountsStore.getState().loadAccounts();
    expect(useAccountsStore.getState().accounts).toHaveLength(0);
  });

  it('should migrate legacy IndexedDB accounts to the server and delete the local database', async () => {
    localStorage.clear();
    await seedLegacyAccount(mockAccount);

    await useAccountsStore.getState().loadAccounts();

    expect(serverAccounts).toHaveLength(1);
    expect(serverAccounts[0].email).toBe('test@example.com');
    expect(useAccountsStore.getState().accounts).toHaveLength(1);
    expect(localStorage.getItem('asspp-server-accounts-migrated')).toBe('true');
    expect(localStorage.getItem('asspp-legacy-accounts-db-deleted')).toBe('true');
    await expectLegacyAccountsDatabaseEmpty();
  });

  it('should delete stale legacy IndexedDB accounts when migration was already marked complete', async () => {
    await seedLegacyAccount(mockAccount);

    await useAccountsStore.getState().loadAccounts();

    expect(serverAccounts).toHaveLength(0);
    expect(useAccountsStore.getState().accounts).toHaveLength(0);
    expect(localStorage.getItem('asspp-legacy-accounts-db-deleted')).toBe('true');
    await expectLegacyAccountsDatabaseEmpty();
  });

  it('should deduplicate concurrent loadAccounts calls during migration', async () => {
    localStorage.clear();
    await seedLegacyAccount(mockAccount);

    const fetchMock = vi.mocked(globalThis.fetch);
    fetchMock.mockClear();

    await Promise.all([useAccountsStore.getState().loadAccounts(), useAccountsStore.getState().loadAccounts()]);

    const getCalls = fetchMock.mock.calls.filter(
      ([input, init]) => String(input) === '/api/accounts' && (!init?.method || init.method === 'GET'),
    );
    const postCalls = fetchMock.mock.calls.filter(
      ([input, init]) => String(input) === '/api/accounts' && init?.method === 'POST',
    );
    expect(getCalls).toHaveLength(1);
    expect(postCalls).toHaveLength(1);
    expect(useAccountsStore.getState().accounts).toHaveLength(1);
  });

  it('should surface errors when loading accounts fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response({ error: 'Unable to read account vault' }, 500)),
    );

    await useAccountsStore.getState().loadAccounts();

    expect(useAccountsStore.getState().loading).toBe(false);
    expect(useAccountsStore.getState().error).toBe('Unable to read account vault');
    expect(
      useToastStore.getState().toasts.some((t) => t.type === 'error' && t.message === 'Unable to read account vault'),
    ).toBe(true);
  });
});

async function seedLegacyAccount(account: Account): Promise<void> {
  const db = await openDB('asspp-accounts', 1, {
    upgrade(database) {
      if (!database.objectStoreNames.contains('accounts')) {
        database.createObjectStore('accounts', { keyPath: 'email' });
      }
    },
  });
  await db.put('accounts', account);
  db.close();
}

async function expectLegacyAccountsDatabaseEmpty(): Promise<void> {
  const db = await openDB('asspp-accounts', 1, {
    upgrade(database) {
      if (!database.objectStoreNames.contains('accounts')) {
        database.createObjectStore('accounts', { keyPath: 'email' });
      }
    },
  });
  expect(await db.getAll('accounts')).toHaveLength(0);
  db.close();
}

function response(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
  } as Response;
}
