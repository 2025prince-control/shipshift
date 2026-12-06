import Papa from 'papaparse';

export const REQUIRED_COLUMNS = [
  'Shipment_ID',
  'Tracking_Event',
  'Expected_Reason',
  'Expected_Status',
  'Expected_Customer_Update',
];

// Normalize text for fair comparison (ignores case and extra spaces)
export function normalizeText(value) {
  return String(value || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

// Parse and validate uploaded CSV text
export function parseShipmentCsv(csvText) {
  const parsed = Papa.parse(csvText, {
    header: true,
    skipEmptyLines: 'greedy',
    transformHeader: (h) => h.trim(),
  });

  const headers = parsed.meta.fields || [];
  const missing = REQUIRED_COLUMNS.filter((col) => !headers.includes(col));

  if (missing.length > 0) {
    return {
      rows: [],
      error: `Missing required CSV columns: ${missing.join(', ')}. Expected: ${REQUIRED_COLUMNS.join(', ')}`,
    };
  }

  const rows = parsed.data.map((row, index) => ({
    rowNumber: index + 1,
    Shipment_ID: (row.Shipment_ID || '').trim(),
    Tracking_Event: (row.Tracking_Event || '').trim(),
    Expected_Reason: (row.Expected_Reason || '').trim(),
    Expected_Status: (row.Expected_Status || '').trim(),
    Expected_Customer_Update: (row.Expected_Customer_Update || '').trim(),
  }));

  if (rows.length === 0) {
    return {
      rows: [],
      error: 'The CSV has valid headers, but contains no shipment rows.',
    };
  }

  return { rows, error: null };
}

// Download an array of objects as a CSV file
export function downloadCsv(filename, dataRows) {
  const csv = Papa.unparse(dataRows);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
