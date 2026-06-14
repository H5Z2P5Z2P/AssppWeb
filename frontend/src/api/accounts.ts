import { apiDelete, apiGet, apiPost } from './client';
import type { Account } from '../types';

export function fetchAccounts(): Promise<Account[]> {
  return apiGet<Account[]>('/api/accounts');
}

export function saveAccount(account: Account): Promise<Account> {
  return apiPost<Account>('/api/accounts', account);
}

export function deleteAccount(email: string): Promise<void> {
  return apiDelete(`/api/accounts/${encodeURIComponent(email)}`);
}

export function clearAccounts(): Promise<void> {
  return apiDelete('/api/accounts');
}
