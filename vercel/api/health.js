import { guardEndpoint } from '../lib/security.js';

export default async function handler(req, res) {
  const ctx = await guardEndpoint(req, res, {
    method: 'GET',
    rateScope: 'health',
    burstLimit: 15,
    dailyLimit: 240,
    requireBody: false,
  });
  if (!ctx) return;

  return res.status(200).json({ ok: true });
}
