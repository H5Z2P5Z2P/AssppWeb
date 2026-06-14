import { useEffect, useRef, useState } from "react";
import { useDownloadsStore } from "../store/downloads";
import { useAccounts } from "./useAccounts";
import { accountHash } from "../utils/account";

export function useDownloads() {
  const {
    tasks,
    loading,
    fetchTasks,
    startDownload,
    pauseDownload,
    resumeDownload,
    deleteDownload,
  } = useDownloadsStore();
  const { accounts } = useAccounts();
  const hashesRef = useRef<string | null>(null);
  const [hashToEmail, setHashToEmail] = useState<Record<string, string>>({});

  useEffect(() => {
    let cancelled = false;
    (async () => {
      // Calculate original hashes preserving the order corresponding to 'accounts'
      const hashes = await Promise.all(accounts.map((a) => accountHash(a)));
      // Use slice() before sort() so we don't mutate the original 'hashes' array
      const map: Record<string, string> = {};
      for (let i = 0; i < accounts.length; i++) {
        // Now hashes[i] correctly maps to accounts[i]
        map[hashes[i]] = accounts[i].email;
      }
      setHashToEmail(map);

      const key = hashes.slice().sort().join(",");
      if (cancelled) return;
      if (key === hashesRef.current) return;
      hashesRef.current = key;

      // Fetch immediately after hashes are set so downloads appear on first visit.
      // An empty hash list means the server returns all visible system downloads.
      fetchTasks();
    })();
    return () => {
      cancelled = true;
    };
  }, [accounts, fetchTasks]);

  return {
    tasks,
    loading,
    hashToEmail,
    fetchTasks,
    startDownload,
    pauseDownload,
    resumeDownload,
    deleteDownload,
  };
}
