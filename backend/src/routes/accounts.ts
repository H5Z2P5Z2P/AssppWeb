import { Router, Request, Response } from 'express';
import { clearAccounts, deleteAccount, listAccounts, saveAccount } from '../services/accountStore.js';

const router = Router();

function isValidationError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message === 'Account must be an object' || error.message === 'Account email is required')
  );
}

function getEmailParam(req: Request): string {
  const email = req.params.email;
  return Array.isArray(email) ? email[0] : email;
}

router.get('/accounts', async (_req: Request, res: Response) => {
  try {
    res.json(await listAccounts());
  } catch (error) {
    console.error('[Accounts] Failed to read account vault:', error instanceof Error ? error.message : error);
    res.status(500).json({ error: 'Unable to read account vault' });
  }
});

router.post('/accounts', async (req: Request, res: Response) => {
  try {
    res.json(await saveAccount(req.body));
  } catch (error) {
    if (isValidationError(error)) {
      res.status(400).json({ error: (error as Error).message });
      return;
    }

    console.error('[Accounts] Failed to save account:', error instanceof Error ? error.message : error);
    res.status(500).json({ error: 'Unable to write account vault' });
  }
});

router.delete('/accounts', async (_req: Request, res: Response) => {
  try {
    await clearAccounts();
    res.status(204).end();
  } catch (error) {
    console.error('[Accounts] Failed to clear account vault:', error instanceof Error ? error.message : error);
    res.status(500).json({ error: 'Unable to write account vault' });
  }
});

router.delete('/accounts/:email', async (req: Request, res: Response) => {
  try {
    const removed = await deleteAccount(getEmailParam(req));
    if (!removed) {
      res.status(404).json({ error: 'Account not found' });
      return;
    }

    res.status(204).end();
  } catch (error) {
    console.error('[Accounts] Failed to delete account:', error instanceof Error ? error.message : error);
    res.status(500).json({ error: 'Unable to write account vault' });
  }
});

export default router;
