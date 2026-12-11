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

/**
 * Classifies Gemini SDK / HTTP errors into safe, user-friendly messages
 * and determines whether the error is temporary (retryable) or permanent.
 */
function classifyGeminiError(err) {
  const rawMsg = err instanceof Error ? err.message : String(err || '');
  const lower = rawMsg.toLowerCase();

  let numericCode = typeof err?.status === 'number' ? err.status : null;
  if (!numericCode) {
    const codeMatch = rawMsg.match(/\b(400|401|403|404|429|500|502|503|504)\b/);
    if (codeMatch) numericCode = Number(codeMatch[1]);
  }

  // Permanent errors — do NOT retry
  if (
    numericCode === 401 ||
    numericCode === 403 ||
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('permission_denied')
  ) {
    return {
      statusCode: numericCode || 401,
      retryable: false,
      isQuotaError: false,
      message: 'API authentication failed. Check the backend GEMINI_API_KEY configuration.',
    };
  }

  if (numericCode === 400 || lower.includes('invalid_argument')) {
    return {
      statusCode: 400,
      retryable: false,
      isQuotaError: false,
      message: 'Invalid request sent to the AI service.',
    };
  }

  if (numericCode === 404 || lower.includes('not_found')) {
    return {
      statusCode: 404,
      retryable: false,
      isQuotaError: false,
      message: 'Configured Gemini model was not found. Check GEMINI_FLASH_LITE_MODEL.',
    };
  }

  // Temporary rate-limit / quota errors — retryable with backoff
  if (
    numericCode === 429 ||
    lower.includes('resource_exhausted') ||
    lower.includes('rate limit') ||
    lower.includes('quota')
  ) {
    return {
      statusCode: 429,
      retryable: true,
      isQuotaError: true,
      message: 'AI service rate limit or quota reached. Please wait a moment and retry.',
    };
  }

  // Temporary high-demand / server errors (503, 500, 502, 504) — retryable
  if (
    numericCode === 503 ||
    numericCode === 500 ||
    numericCode === 502 ||
    numericCode === 504 ||
    lower.includes('unavailable') ||
    lower.includes('high demand') ||
    lower.includes('overloaded') ||
    lower.includes('etimedout') ||
    lower.includes('econnreset') ||
    lower.includes('fetch failed')
  ) {
    return {
      statusCode: numericCode || 503,
      retryable: true,
      isQuotaError: false,
      message: 'AI service is temporarily unavailable due to high demand. Please retry.',
    };
  }

  // Unknown error — do not expose raw stack/JSON
  return {
    statusCode: 500,
    retryable: false,
    isQuotaError: false,
    message: 'Unable to process shipment with the AI service.',
  };
}

export async function analyzeShipment({ shipmentId, trackingEvent }) {
  if (!shipmentId || !trackingEvent) {
    return {
      statusCode: 400,
      body: {
        success: false,
        retryable: false,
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
        retryable: false,
        modelId,
        responseTimeMs: 0,
        error: 'GEMINI_API_KEY is not configured on the backend.',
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
          retryable: true,
          modelId,
          responseTimeMs,
          error: 'AI service returned an empty response. Please retry.',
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
    const classified = classifyGeminiError(err);

    return {
      statusCode: classified.statusCode,
      body: {
        success: false,
        retryable: classified.retryable,
        isQuotaError: classified.isQuotaError,
        modelId,
        responseTimeMs,
        error: classified.message,
      },
    };
  }
}
