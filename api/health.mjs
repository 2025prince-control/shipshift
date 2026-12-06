import { getConfig } from '../backend/geminiLogic.js';

export default function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }
  const cfg = getConfig();
  return res.status(200).json({
    ok: true,
    hasApiKey: cfg.hasApiKey,
    flashLiteModel: cfg.flashLiteModel,
  });
}
