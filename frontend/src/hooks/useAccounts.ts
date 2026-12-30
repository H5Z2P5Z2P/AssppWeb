import { useAccountsStore } from '../store/accounts';

export function useAccounts() {
  const { accounts, loading, error, loadAccounts, addAccount, removeAccount, updateAccount, clearAccounts } =
    useAccountsStore();

  function getAccount(email: string) {
    const normalized = email.toLowerCase();
    return accounts.find((a) => a.email.toLowerCase() === normalized);
  }

  return {
    accounts,
    loading,
    error,
    loadAccounts,
    addAccount,
    removeAccount,
    updateAccount,
    clearAccounts,
    getAccount,
  };
}
