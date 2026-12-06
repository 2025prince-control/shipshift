import { analyzeShipment } from '../backend/geminiLogic.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }
  const { shipmentId, trackingEvent } = req.body || {};
  const result = await analyzeShipment({ shipmentId, trackingEvent });
  return res.status(result.statusCode).json(result.body);
}
