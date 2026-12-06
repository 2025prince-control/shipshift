import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { analyzeShipment, getConfig } from './geminiLogic.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load environment variables from the project root .env file
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const app = express();
const PORT = Number(process.env.PORT) || 3001;

app.use(cors());
app.use(express.json());

// Health check endpoint (never exposes the actual API key)
app.get('/api/health', (_req, res) => {
  const cfg = getConfig();
  res.json({
    ok: true,
    hasApiKey: cfg.hasApiKey,
    flashLiteModel: cfg.flashLiteModel,
  });
});

// Analyze a single shipment row with Gemini Flash-Lite
app.post('/api/analyze', async (req, res) => {
  const { shipmentId, trackingEvent } = req.body || {};
  const result = await analyzeShipment({ shipmentId, trackingEvent });
  return res.status(result.statusCode).json(result.body);
});

app.listen(PORT, () => {
  const cfg = getConfig();
  console.log(`ShipShift AI backend running on http://localhost:${PORT}`);
  console.log(`API Key configured: ${cfg.hasApiKey ? 'YES' : 'NO (set GEMINI_API_KEY in .env)'}`);
  console.log(`Model -> Flash-Lite: ${cfg.flashLiteModel}`);
});
