import { Router, Request, Response } from 'express';
import {
  clearAccounts,
  deleteAccount,
  listAccounts,
  saveAccount,
} from '../services/accountStore.js';

const router = Router();

function isValidationError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message === 'Account must be an object' ||
      error.message === 'Account email is required')
  );
}

function getEmailParam(req: Request): string {
  const email = req.params.email;
  return Array.isArray(email) ? email[0] : email;
}

router.get('/accounts', (_req: Request, res: Response) => {
  try {
    res.json(listAccounts());
  } catch {
    res.status(500).json({ error: 'Unable to read account vault' });
  }
});

router.post('/accounts', (req: Request, res: Response) => {
  try {
    res.json(saveAccount(req.body));
  } catch (error) {
    if (isValidationError(error)) {
      res.status(400).json({ error: (error as Error).message });
      return;
    }

    res.status(500).json({ error: 'Unable to write account vault' });
  }
});

router.delete('/accounts', (_req: Request, res: Response) => {
  try {
    clearAccounts();
    res.status(204).end();
  } catch {
    res.status(500).json({ error: 'Unable to write account vault' });
  }
});

router.delete('/accounts/:email', (req: Request, res: Response) => {
  try {
    const removed = deleteAccount(getEmailParam(req));
    if (!removed) {
      res.status(404).json({ error: 'Account not found' });
      return;
    }

    res.status(204).end();
  } catch {
    res.status(500).json({ error: 'Unable to write account vault' });
  }
});

export default router;
