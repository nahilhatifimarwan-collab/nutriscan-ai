import { guardEndpoint, issueClientToken } from '../lib/security.js';

export default async function handler(req, res) {
  const ctx = await guardEndpoint(req, res, {
    method: 'GET',
    rateScope: 'health',
    burstLimit: 15,
    dailyLimit: 240,
    requireBody: false,
  });
  if (!ctx) return;

  const url = new URL(req.url || '/api/health', 'https://localhost');
  if (url.searchParams.get('token') === '1') {
    return res.status(200).json({ ok: true, token: issueClientToken(req) });
  }
  return res.status(200).json({ ok: true });
}
