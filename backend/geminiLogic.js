import { GoogleGenAI, Type } from '@google/genai';

export const ALLOWED_REASONS = [
  'Weather',
  'Customer Unavailable',
  'Vehicle Breakdown',
  'Address Issue',
  'Other',
  'None',
];

export const ALLOWED_STATUSES = ['Delayed', 'On Time', 'Delivered'];

export const PROMPT_TEMPLATE = `You are ShipShift AI, a shipment operations assistant.
Analyze the shipment tracking event below and return ONLY valid JSON.

STRICT RULES:
1. Use ONLY the provided Shipment_ID and Tracking_Event text.
2. Do NOT invent causes, dates, locations, refunds, or promises.
3. exceptionReason MUST be EXACTLY ONE of these categories (do NOT put a sentence or explanation in exceptionReason):
   - "Weather"
   - "Customer Unavailable"
   - "Vehicle Breakdown"
   - "Address Issue"
   - "Other" (use for customs, damage, carrier sorting/hub delays, or unclear/unknown events)
   - "None" (use for normal on-time transit or delivered shipments with no exception)
4. shipmentStatus MUST be EXACTLY ONE of:
   - "Delayed"
   - "On Time"
   - "Delivered"
5. customerUpdateDraft must be a separate polite, factual natural-language message explaining the event for human review.
6. If the tracking event is unclear or incomplete, set exceptionReason to "Other" and humanReviewRequired to true.

Shipment_ID: {{Shipment_ID}}
Tracking_Event: {{Tracking_Event}}`;

const RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    exceptionReason: { type: Type.STRING, enum: ALLOWED_REASONS },
    shipmentStatus: { type: Type.STRING, enum: ALLOWED_STATUSES },
    customerUpdateDraft: { type: Type.STRING },
    humanReviewRequired: { type: Type.BOOLEAN },
  },
  required: [
    'exceptionReason',
    'shipmentStatus',
    'customerUpdateDraft',
    'humanReviewRequired',
  ],
};

export function getConfig() {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  const flashLiteModel =
    (process.env.GEMINI_FLASH_LITE_MODEL || '').trim() || 'gemini-3.5-flash-lite';

  return {
    apiKey,
    hasApiKey: apiKey.length > 0,
    flashLiteModel,
  };
}

export async function analyzeShipment({ shipmentId, trackingEvent }) {
  if (!shipmentId || !trackingEvent) {
    return {
      statusCode: 400,
      body: {
        success: false,
        error: 'Both shipmentId and trackingEvent are required.',
      },
    };
  }

  const cfg = getConfig();
  const modelId = cfg.flashLiteModel;

  if (!cfg.hasApiKey) {
    return {
      statusCode: 503,
      body: {
        success: false,
        modelId,
        responseTimeMs: 0,
        error:
          'GEMINI_API_KEY is not set in environment variables on the backend.',
      },
    };
  }

  const prompt = PROMPT_TEMPLATE
    .replace('{{Shipment_ID}}', String(shipmentId))
    .replace('{{Tracking_Event}}', String(trackingEvent));

  const ai = new GoogleGenAI({ apiKey: cfg.apiKey });
  const startTime = Date.now();

  try {
    const response = await ai.models.generateContent({
      model: modelId,
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
        responseSchema: RESPONSE_SCHEMA,
        temperature: 0.1,
      },
    });

    const responseTimeMs = Date.now() - startTime;
    const text = (response.text || '').trim();

    if (!text) {
      return {
        statusCode: 200,
        body: {
          success: false,
          modelId,
          responseTimeMs,
          error: 'Gemini returned an empty response.',
        },
      };
    }

    const parsed = JSON.parse(text);
    const rawReason = String(parsed.exceptionReason || '').trim();
    const rawStatus = String(parsed.shipmentStatus || '').trim();
    const matchedReason =
      ALLOWED_REASONS.find((r) => r.toLowerCase() === rawReason.toLowerCase()) || 'Other';
    const matchedStatus =
      ALLOWED_STATUSES.find((s) => s.toLowerCase() === rawStatus.toLowerCase()) || 'Delayed';

    return {
      statusCode: 200,
      body: {
        success: true,
        modelId,
        responseTimeMs,
        data: {
          exceptionReason: matchedReason,
          shipmentStatus: matchedStatus,
          customerUpdateDraft: String(parsed.customerUpdateDraft || '').trim(),
          humanReviewRequired: Boolean(parsed.humanReviewRequired),
        },
      },
    };
  } catch (err) {
    const responseTimeMs = Date.now() - startTime;
    const rawMsg = err instanceof Error ? err.message : 'Gemini API request failed.';
    const lower = rawMsg.toLowerCase();
    const isQuotaError =
      lower.includes('429') ||
      lower.includes('quota') ||
      lower.includes('rate limit') ||
      lower.includes('resource_exhausted');

    return {
      statusCode: isQuotaError ? 429 : 200,
      body: {
        success: false,
        isQuotaError,
        modelId,
        responseTimeMs,
        error: isQuotaError
          ? 'Gemini API quota or rate limit reached. Processing stopped—please wait a moment or check your API plan before retrying.'
          : rawMsg,
      },
    };
  }
}
