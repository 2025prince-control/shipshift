import { useEffect, useRef, useState } from 'react';
import {
  downloadCsv,
  normalizeText,
  parseShipmentCsv,
  REQUIRED_COLUMNS,
} from './csvUtils';

function isOnTime(status) {
  const s = normalizeText(status);
  return s === 'on time' || s === 'delivered';
}

function getStatusPillClass(status) {
  const s = normalizeText(status);
  if (s === 'delivered') return 'pill pill-green';
  if (s === 'on time') return 'pill pill-blue';
  if (s === 'delayed') return 'pill pill-amber';
  return 'pill';
}

function getReasonPillClass(reason) {
  const r = normalizeText(reason);
  if (r === 'none') return 'pill pill-green';
  if (!r) return 'pill';
  return 'pill pill-amber';
}

export default function App() {
  const [activeTab, setActiveTab] = useState('shipments');
  const [health, setHealth] = useState(null);
  const [backendError, setBackendError] = useState('');

  // Uploaded CSV state
  const [shipments, setShipments] = useState([]);
  const [csvError, setCsvError] = useState('');
  const [datasetName, setDatasetName] = useState('');
  const [selectedIds, setSelectedIds] = useState([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [isDragging, setIsDragging] = useState(false);
  const [sampleIndex, setSampleIndex] = useState(0);

  // Gemini Flash-Lite results & editable drafts (no automatic calls on upload)
  const [aiResults, setAiResults] = useState({});
  const [editedDrafts, setEditedDrafts] = useState({});

  // Processing & error state
  const [isRunning, setIsRunning] = useState(false);
  const [progressText, setProgressText] = useState('');
  const [actionMessage, setActionMessage] = useState('');
  const [quotaError, setQuotaError] = useState('');
  const [copiedId, setCopiedId] = useState('');

  // Validation Audit state
  const [ruleBasedResults, setRuleBasedResults] = useState({});
  const [auditNotes, setAuditNotes] = useState({});

  // Reliability Test state (single selected row, Gemini Flash-Lite only, 1..10 runs, default 3)
  const [relShipmentId, setRelShipmentId] = useState('');
  const [relTargetRuns, setRelTargetRuns] = useState(3);
  const [relConfirmOpen, setRelConfirmOpen] = useState(false);
  const [relIsRunning, setRelIsRunning] = useState(false);
  const [relStopRequested, setRelStopRequested] = useState(false);
  const [relCompletedRuns, setRelCompletedRuns] = useState([]);
  const [relFailedRuns, setRelFailedRuns] = useState([]);
  const [relCallsAttempted, setRelCallsAttempted] = useState(0);
  const [relStatusMsg, setRelStatusMsg] = useState('');
  const relStopRef = useRef(false);

  useEffect(() => {
    fetch('/api/health')
      .then((res) => res.json())
      .then((data) => {
        setHealth(data);
        setBackendError('');
      })
      .catch(() => {
        setBackendError('Cannot reach backend server on port 3001.');
      });
  }, []);

  function resetAfterUpload(rows, name) {
    setCsvError('');
    setQuotaError('');
    setActionMessage(`Loaded ${rows.length} shipment rows (${Math.min(2, rows.length)} selected).`);
    setShipments(rows);
    setDatasetName(name);
    setSearchQuery('');
    setSelectedIds(rows.slice(0, 2).map((r) => r.Shipment_ID));
    setAiResults({});
    setEditedDrafts({});
    setRuleBasedResults({});
    setAuditNotes({});
    setRelShipmentId(rows[0]?.Shipment_ID || '');
    setRelCompletedRuns([]);
    setRelFailedRuns([]);
    setRelCallsAttempted(0);
    setRelConfirmOpen(false);
    setRelStatusMsg('');
  }

  function processCsvFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const result = parseShipmentCsv(String(reader.result || ''));
      if (result.error) {
        setCsvError(result.error);
        setShipments([]);
        setSelectedIds([]);
        setDatasetName('');
      } else {
        resetAfterUpload(result.rows, file.name);
      }
    };
    reader.readAsText(file);
  }

  function handleFileUpload(event) {
    const file = event.target.files?.[0];
    processCsvFile(file);
    event.target.value = '';
  }

  function handleDrop(event) {
    event.preventDefault();
    setIsDragging(false);
    const file = event.dataTransfer.files?.[0];
    processCsvFile(file);
  }

  async function handleLoadSample() {
    const sampleFiles = ['sample_shipment_data.csv', 'sample_shipment_data_2.csv'];
    const nextIndex = shipments.length === 0 ? 0 : (sampleIndex + 1) % sampleFiles.length;
    const filename = sampleFiles[nextIndex];
    try {
      const res = await fetch(`/${filename}`);
      if (!res.ok) throw new Error('Sample CSV not found.');
      const text = await res.text();
      const result = parseShipmentCsv(text);
      if (result.error) {
        setCsvError(result.error);
      } else {
        setSampleIndex(nextIndex);
        resetAfterUpload(result.rows, filename);
      }
    } catch (err) {
      setCsvError(err.message || 'Failed to load sample CSV.');
    }
  }

  function toggleRowSelection(id) {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  }

  function selectTwoRows() {
    const two = shipments.slice(0, 2).map((r) => r.Shipment_ID);
    setSelectedIds(two);
    setQuotaError('');
    setActionMessage(
      two.length > 0
        ? `Selected ${two.join(', ')} for testing.`
        : 'No rows available to select.'
    );
  }

  function selectAllRows() {
    setSelectedIds(shipments.map((r) => r.Shipment_ID));
    setQuotaError('');
    setActionMessage(`Selected all ${shipments.length} rows.`);
  }

  function clearSelection() {
    setSelectedIds([]);
    setActionMessage('Selection cleared.');
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // Calls /api/analyze with exponential backoff for temporary errors (503, 500, 502, 504, 429).
  // Does NOT retry permanent errors (400, 401, 403, 404, missing API key).
  async function analyzeRowWithRetry(row, labelPrefix) {
    const MAX_RETRIES = 3;
    const BASE_DELAY_MS = 1000;
    let lastData = null;

    for (let attempt = 1; attempt <= MAX_RETRIES + 1; attempt++) {
      setProgressText(
        attempt === 1
          ? `${labelPrefix} ${row.Shipment_ID}...`
          : `${labelPrefix} ${row.Shipment_ID} (retry ${attempt - 1}/${MAX_RETRIES})...`
      );

      let resStatus = 0;
      let data;

      try {
        const res = await fetch('/api/analyze', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            shipmentId: row.Shipment_ID,
            trackingEvent: row.Tracking_Event,
          }),
        });
        resStatus = res.status;

        const text = await res.text();
        try {
          data = JSON.parse(text);
        } catch {
          const isTempHttp = [500, 502, 503, 504, 429].includes(res.status);
          data = {
            success: false,
            retryable: isTempHttp,
            responseTimeMs: 0,
            error: isTempHttp
              ? 'AI service is temporarily unavailable. Please retry.'
              : `Unexpected server response (HTTP ${res.status}).`,
          };
        }
      } catch {
        data = {
          success: false,
          retryable: true,
          responseTimeMs: 0,
          error: 'Temporary network error contacting AI service.',
        };
      }

      lastData = data;

      if (data.success) {
        return data;
      }

      const isTemporary =
        data.retryable === true || [500, 502, 503, 504, 429].includes(resStatus);

      // Do not retry permanent errors (invalid API key, 400, 404, missing key)
      if (!isTemporary || attempt > MAX_RETRIES) {
        return lastData;
      }

      const delayMs = BASE_DELAY_MS * Math.pow(2, attempt - 1);
      setProgressText(
        `AI service busy on ${row.Shipment_ID} — retrying in ${Math.round(
          delayMs / 1000
        )}s (attempt ${attempt + 1}/${MAX_RETRIES + 1})...`
      );
      await sleep(delayMs);
    }

    return lastData;
  }

  function storeRowResult(shipmentId, data) {
    setAiResults((prev) => {
      // Never overwrite an already successful result with an error
      if (prev[shipmentId]?.success && !data.success) {
        return prev;
      }
      return { ...prev, [shipmentId]: data };
    });

    if (data.success && data.data?.customerUpdateDraft) {
      setEditedDrafts((prev) => {
        if (prev[shipmentId] !== undefined) return prev;
        return { ...prev, [shipmentId]: data.data.customerUpdateDraft };
      });
    }
  }

  // Run Gemini Flash-Lite ONLY on selected rows that have not already succeeded
  async function runFlashLiteOnSelected(rowsOverride = null) {
    if (isRunning) return;

    let targetRows;
    if (Array.isArray(rowsOverride)) {
      targetRows = rowsOverride;
    } else {
      if (selectedIds.length === 0) {
        setActionMessage('Select at least one row or click "Test with 2 rows".');
        return;
      }
      targetRows = shipments.filter(
        (r) => selectedIds.includes(r.Shipment_ID) && !aiResults[r.Shipment_ID]?.success
      );
      if (targetRows.length === 0) {
        setActionMessage('All selected rows have already been processed successfully.');
        return;
      }
    }

    setIsRunning(true);
    setQuotaError('');
    setActionMessage('');

    let completedInRun = 0;
    let failedInRun = 0;
    let lastFailureMsg = '';

    for (let i = 0; i < targetRows.length; i++) {
      const row = targetRows[i];
      const data = await analyzeRowWithRetry(
        row,
        `Processing (${i + 1}/${targetRows.length})`
      );

      storeRowResult(row.Shipment_ID, data);

      if (data.success) {
        completedInRun += 1;
      } else {
        failedInRun += 1;
        lastFailureMsg = data.error || 'AI service is temporarily unavailable.';
        // Permanent auth/config error: stop batch immediately
        if (data.retryable === false) {
          setQuotaError(lastFailureMsg);
          break;
        }
      }
    }

    setProgressText('');
    setIsRunning(false);

    if (failedInRun > 0 && completedInRun === 0 && !lastFailureMsg.includes('API authentication')) {
      setQuotaError(
        'AI service is temporarily unavailable after retry attempts. Failed records are marked as requiring retry.'
      );
    } else if (failedInRun > 0 && completedInRun > 0) {
      setActionMessage(
        `Completed ${completedInRun} row(s). ${failedInRun} row(s) failed and are marked for retry.`
      );
    } else if (completedInRun > 0) {
      setActionMessage(
        `Completed ${completedInRun} row(s). Review drafts below before copying or exporting.`
      );
    }
  }

  async function retrySingleRow(row) {
    if (isRunning || aiResults[row.Shipment_ID]?.success) return;
    await runFlashLiteOnSelected([row]);
  }

  async function retryAllFailed() {
    if (isRunning) return;
    const failedRows = shipments.filter(
      (r) => aiResults[r.Shipment_ID] && !aiResults[r.Shipment_ID].success
    );
    if (failedRows.length === 0) return;
    await runFlashLiteOnSelected(failedRows);
  }

  async function handleCopyDraft(id, text) {
    await navigator.clipboard.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId(''), 1800);
  }

  function handleDownloadProcessed() {
    const rows = shipments.map((row) => {
      const res = aiResults[row.Shipment_ID];
      const draft = editedDrafts[row.Shipment_ID] ?? res?.data?.customerUpdateDraft ?? '';
      return {
        Shipment_ID: row.Shipment_ID,
        Tracking_Event: row.Tracking_Event,
        Expected_Reason: row.Expected_Reason,
        Expected_Status: row.Expected_Status,
        Expected_Customer_Update: row.Expected_Customer_Update,
        AI_Model: res?.modelId || 'Not run',
        AI_Reason: res?.data?.exceptionReason || '',
        AI_Status: res?.data?.shipmentStatus || '',
        AI_Customer_Update_Draft: draft,
        Human_Review_Required: res?.data ? String(res.data.humanReviewRequired) : '',
        Error: res?.error || '',
      };
    });
    downloadCsv('shipshift_processed_flash_lite.csv', rows);
  }

  // Deterministic rule-based check (0 API calls) for untested rows only
  function classifyRuleBased(trackingEvent) {
    const t = normalizeText(trackingEvent);
    if (t.includes('delivered')) {
      return { reason: 'None', status: 'Delivered' };
    }
    if (
      t.includes('storm') ||
      t.includes('flood') ||
      t.includes('wind') ||
      t.includes('fog') ||
      t.includes('thunderstorm') ||
      t.includes('weather')
    ) {
      return { reason: 'Weather', status: 'Delayed' };
    }
    if (
      t.includes('unavailable') ||
      t.includes('not available') ||
      t.includes('not home') ||
      t.includes('nobody available')
    ) {
      return { reason: 'Customer Unavailable', status: 'Delayed' };
    }
    if (
      t.includes('breakdown') ||
      t.includes('mechanical') ||
      t.includes('flat tire') ||
      t.includes('axle')
    ) {
      return { reason: 'Vehicle Breakdown', status: 'Delayed' };
    }
    if (
      t.includes('apartment') ||
      t.includes('address') ||
      t.includes('postal code') ||
      t.includes('gate code')
    ) {
      return { reason: 'Address Issue', status: 'Delayed' };
    }
    if (
      t.includes('customs') ||
      t.includes('damage') ||
      t.includes('crushed') ||
      t.includes('leakage') ||
      t.includes('malfunction') ||
      t.includes('scan event code')
    ) {
      return { reason: 'Other', status: 'Delayed' };
    }
    if (
      t.includes('on schedule') ||
      t.includes('moving normally') ||
      t.includes('no exceptions') ||
      t.includes('ahead of schedule') ||
      t.includes('on time')
    ) {
      return { reason: 'None', status: 'On Time' };
    }
    return { reason: 'Other', status: 'Delayed' };
  }

  function handleRunRuleBasedOnUntested() {
    const nextRule = { ...ruleBasedResults };
    let count = 0;
    for (const row of shipments) {
      const aiRes = aiResults[row.Shipment_ID];
      if (!aiRes?.success) {
        nextRule[row.Shipment_ID] = classifyRuleBased(row.Tracking_Event);
        count += 1;
      }
    }
    setRuleBasedResults(nextRule);
    setActionMessage(`Rule-based check completed for ${count} untested row(s).`);
  }

  // Validation Audit data (clearly separates AI runs from rule-based/untested rows)
  const validationRows = shipments.map((row) => {
    const res = aiResults[row.Shipment_ID];
    const rb = ruleBasedResults[row.Shipment_ID];

    let sourceType = 'untested';
    let sourceLabel = 'Not AI-tested';
    let actualReason = 'Not tested';
    let actualStatus = 'Not tested';

    if (res?.success && res.data) {
      sourceType = 'ai';
      sourceLabel = 'AI Run';
      actualReason = res.data.exceptionReason;
      actualStatus = res.data.shipmentStatus;
    } else if (res?.error) {
      sourceType = 'ai_error';
      sourceLabel = 'AI Error';
      actualReason = 'ERROR';
      actualStatus = 'ERROR';
    } else if (rb) {
      sourceType = 'rule_based';
      sourceLabel = 'Rule-Based (No AI)';
      actualReason = rb.reason;
      actualStatus = rb.status;
    }

    const isEvaluated = sourceType === 'ai' || sourceType === 'rule_based';
    const reasonCorrect =
      isEvaluated && normalizeText(row.Expected_Reason) === normalizeText(actualReason);
    const statusCorrect =
      isEvaluated && normalizeText(row.Expected_Status) === normalizeText(actualStatus);

    let autoNote = '';
    if (sourceType === 'ai_error') {
      autoNote = res.error;
    } else if (isEvaluated && (!reasonCorrect || !statusCorrect)) {
      const parts = [];
      if (!reasonCorrect) {
        parts.push(`Reason: expected "${row.Expected_Reason}", got "${actualReason}"`);
      }
      if (!statusCorrect) {
        parts.push(`Status: expected "${row.Expected_Status}", got "${actualStatus}"`);
      }
      autoNote = parts.join('; ');
    }

    return {
      Shipment_ID: row.Shipment_ID,
      sourceType,
      sourceLabel,
      Expected_Reason: row.Expected_Reason,
      Actual_Reason: actualReason,
      Expected_Status: row.Expected_Status,
      Actual_Status: actualStatus,
      Reason_Correct: reasonCorrect,
      Status_Correct: statusCorrect,
      evaluated: isEvaluated,
      note: auditNotes[row.Shipment_ID] ?? autoNote,
    };
  });

  function handleDownloadValidation() {
    const exportRows = validationRows.map((r) => ({
      Shipment_ID: r.Shipment_ID,
      Validation_Source: r.sourceLabel,
      Expected_Reason: r.Expected_Reason,
      Actual_Reason: r.Actual_Reason,
      Expected_Status: r.Expected_Status,
      Actual_Status: r.Actual_Status,
      Reason_Correct: r.evaluated ? (r.Reason_Correct ? 'TRUE' : 'FALSE') : 'NOT_TESTED',
      Status_Correct: r.evaluated ? (r.Status_Correct ? 'TRUE' : 'FALSE') : 'NOT_TESTED',
      Error_Fix_Notes: r.note,
    }));
    downloadCsv('shipshift_validation_audit_flash_lite.csv', exportRows);
  }

  // Reliability Test helpers (single selected row, Gemini Flash-Lite only, max 10 calls total)
  const relSelectedRow =
    shipments.find((s) => s.Shipment_ID === relShipmentId) || shipments[0] || null;
  const relRemainingCalls = Math.max(0, relTargetRuns - relCallsAttempted);

  function resetReliabilityTest() {
    setRelCompletedRuns([]);
    setRelFailedRuns([]);
    setRelCallsAttempted(0);
    setRelConfirmOpen(false);
    setRelStatusMsg('');
    setQuotaError('');
  }

  async function executeReliabilityRuns() {
    if (relIsRunning || !relSelectedRow || relRemainingCalls <= 0) return;

    setRelConfirmOpen(false);
    setRelIsRunning(true);
    setRelStopRequested(false);
    setQuotaError('');
    relStopRef.current = false;

    const callsToRun = relRemainingCalls;
    let currentAttempt = relCallsAttempted;

    for (let i = 0; i < callsToRun; i++) {
      if (relStopRef.current) {
        setRelStatusMsg('Stopped. Completed runs are preserved.');
        break;
      }

      const runNumber = currentAttempt + 1;
      setRelStatusMsg(
        `Running ${relSelectedRow.Shipment_ID} — Call ${runNumber} of ${relTargetRuns}...`
      );

      try {
        const res = await fetch('/api/analyze', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            shipmentId: relSelectedRow.Shipment_ID,
            trackingEvent: relSelectedRow.Tracking_Event,
          }),
        });

        const text = await res.text();
        let data;
        try {
          data = JSON.parse(text);
        } catch {
          data = {
            success: false,
            responseTimeMs: 0,
            error: `Backend returned non-JSON response (HTTP ${res.status}).`,
          };
        }

        currentAttempt += 1;
        setRelCallsAttempted(currentAttempt);

        if (res.status === 429 || data.isQuotaError) {
          setRelFailedRuns((prev) => [
            ...prev,
            {
              runNumber,
              modelId: data.modelId || health?.flashLiteModel || 'Flash-Lite',
              responseTimeMs: data.responseTimeMs || 0,
              error: data.error || 'Gemini API quota or rate limit reached.',
            },
          ]);
          setQuotaError(
            data.error ||
              'Gemini API quota or rate limit reached. Processing stopped.'
          );
          break;
        }

        if (data.success && data.data) {
          setRelCompletedRuns((prev) => [
            ...prev,
            {
              runNumber,
              modelId: data.modelId,
              exceptionReason: data.data.exceptionReason,
              shipmentStatus: data.data.shipmentStatus,
              responseTimeMs: data.responseTimeMs,
            },
          ]);
        } else {
          setRelFailedRuns((prev) => [
            ...prev,
            {
              runNumber,
              modelId: data.modelId || health?.flashLiteModel || 'Flash-Lite',
              responseTimeMs: data.responseTimeMs || 0,
              error: data.error || 'Gemini request failed.',
            },
          ]);
        }
      } catch (err) {
        currentAttempt += 1;
        setRelCallsAttempted(currentAttempt);
        setRelFailedRuns((prev) => [
          ...prev,
          {
            runNumber,
            modelId: health?.flashLiteModel || 'Flash-Lite',
            responseTimeMs: 0,
            error: err?.message || 'Network error calling backend.',
          },
        ]);
      }
    }

    if (!relStopRef.current) {
      setRelStatusMsg((prev) =>
        prev.startsWith('Running') ? 'Reliability test finished.' : prev
      );
    }
    setRelIsRunning(false);
    setRelStopRequested(false);
  }

  function handleStopReliability() {
    relStopRef.current = true;
    setRelStopRequested(true);
    setRelStatusMsg('Stopping after current call...');
  }

  // Consistency = (most frequent identical result count / completed runs) * 100
  let relConsistencyPct = null;
  if (relCompletedRuns.length > 0) {
    const counts = {};
    for (const r of relCompletedRuns) {
      const key = `${normalizeText(r.exceptionReason)}|||${normalizeText(r.shipmentStatus)}`;
      counts[key] = (counts[key] || 0) + 1;
    }
    const maxFreq = Math.max(...Object.values(counts));
    relConsistencyPct = (maxFreq / relCompletedRuns.length) * 100;
  }

  // Dashboard counts
  const totalShipments = shipments.length;
  const onTimeCount = shipments.filter((s) => isOnTime(s.Expected_Status)).length;
  const exceptionCount = totalShipments - onTimeCount;

  // Client-side search filter for Tab 1 table
  const filteredShipments = shipments.filter((row) => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    return (
      row.Shipment_ID.toLowerCase().includes(q) ||
      row.Tracking_Event.toLowerCase().includes(q) ||
      row.Expected_Reason.toLowerCase().includes(q) ||
      row.Expected_Status.toLowerCase().includes(q)
    );
  });

  // Validation totals: compute AI accuracy strictly from actual AI-tested rows
  const aiValidatedRows = validationRows.filter((r) => r.sourceType === 'ai');
  const aiEvalCount = aiValidatedRows.length;
  const aiReasonCorrectCount = aiValidatedRows.filter((r) => r.Reason_Correct).length;
  const aiStatusCorrectCount = aiValidatedRows.filter((r) => r.Status_Correct).length;
  const aiReasonAccPct = aiEvalCount > 0 ? (aiReasonCorrectCount / aiEvalCount) * 100 : 0;
  const aiStatusAccPct = aiEvalCount > 0 ? (aiStatusCorrectCount / aiEvalCount) * 100 : 0;
  const nonAiCount = totalShipments - aiEvalCount;

  return (
    <div className="app-container">
      {/* Header */}
      <header className="header">
        <div className="brand-group">
          <div className="brand-icon" aria-hidden="true">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M14 18V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v11a1 1 0 0 0 1 1h2" />
              <path d="M15 18H9" />
              <path d="M19 18h2a1 1 0 0 0 1-1v-3.65a1 1 0 0 0-.22-.624l-3.48-4.35A1 1 0 0 0 17.52 8H14" />
              <circle cx="17" cy="18" r="2" />
              <circle cx="7" cy="18" r="2" />
            </svg>
          </div>
          <div>
            <h1>ShipShift AI</h1>
            <p>Shipment Exception &amp; Customer Update Workflow</p>
          </div>
        </div>
        {(backendError || (health && !health.hasApiKey)) && (
          <span className="pill pill-red">
            {backendError || 'AI service not configured'}
          </span>
        )}
      </header>

      {/* Navigation */}
      <nav className="nav-tabs" aria-label="Workflow sections">
        {[
          ['shipments', '1. Shipments'],
          ['workflow', '2. AI Workflow & Drafts'],
          ['validation', '3. Validation'],
          ['reliability', '4. Reliability Test'],
        ].map(([id, label]) => (
          <button
            key={id}
            className={`nav-tab ${activeTab === id ? 'active' : ''}`}
            onClick={() => setActiveTab(id)}
          >
            {label}
          </button>
        ))}
      </nav>

      {/* Status & Error Banners */}
      {progressText && (
        <div className="alert alert-info" role="status">
          <span className="spinner" aria-hidden="true" />
          <span>{progressText}</span>
        </div>
      )}
      {actionMessage && !progressText && (
        <div className="alert alert-success" role="status">
          <span>{actionMessage}</span>
        </div>
      )}
      {quotaError && (
        <div className="alert alert-error" role="alert">
          <span>{quotaError}</span>
        </div>
      )}

      {/* TAB 1: SHIPMENTS */}
      {activeTab === 'shipments' && (
        <>
          <div className="stats-grid">
            <div className="stat-box">
              <div className="stat-label">Total Shipments</div>
              <div className="stat-value">{totalShipments}</div>
            </div>
            <div className="stat-box">
              <div className="stat-label">On-Time / Delivered</div>
              <div className="stat-value success">{onTimeCount}</div>
            </div>
            <div className="stat-box">
              <div className="stat-label">Exception Shipments</div>
              <div className="stat-value warning">{exceptionCount}</div>
            </div>
          </div>

          <div className="card">
            <div className="card-header">
              <div>
                <h2>Shipment Dataset</h2>
                <p className="muted">
                  Upload a Google Sheets CSV or load the sample dataset. Uploading does not trigger AI calls.
                </p>
              </div>
              {shipments.length > 0 && (
                <div className="toolbar-group">
                  <label className="btn btn-outline-blue">
                    Upload New CSV
                    <input
                      type="file"
                      accept=".csv,text/csv"
                      onChange={handleFileUpload}
                      style={{ display: 'none' }}
                    />
                  </label>
                  <button className="btn" onClick={handleLoadSample}>
                    Reload Sample
                  </button>
                </div>
              )}
            </div>

            {csvError && (
              <div className="alert alert-error" role="alert">
                <span>{csvError}</span>
              </div>
            )}

            {shipments.length === 0 ? (
              <div
                className={`upload-dropzone ${isDragging ? 'dragging' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDragging(true);
                }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={handleDrop}
              >
                <div className="upload-icon-circle" aria-hidden="true">
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                    <polyline points="17 8 12 3 7 8" />
                    <line x1="12" y1="3" x2="12" y2="15" />
                  </svg>
                </div>
                <p className="upload-title">Drop your shipment CSV here, or choose a file</p>
                <p className="muted">Required columns:</p>
                <div className="schema-chips">
                  {REQUIRED_COLUMNS.map((col) => (
                    <span key={col} className="schema-chip">
                      {col}
                    </span>
                  ))}
                </div>
                <div className="toolbar-group" style={{ justifyContent: 'center' }}>
                  <label className="btn btn-primary">
                    Upload CSV File
                    <input
                      type="file"
                      accept=".csv,text/csv"
                      onChange={handleFileUpload}
                      style={{ display: 'none' }}
                    />
                  </label>
                  <button className="btn" onClick={handleLoadSample}>
                    Load Sample 30-Row CSV
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div className="toolbar">
                  <div className="toolbar-group">
                    <button className="btn btn-outline-blue" onClick={selectTwoRows}>
                      Test with 2 rows
                    </button>
                    <button className="btn" onClick={selectAllRows}>
                      Select All ({shipments.length})
                    </button>
                    <button className="btn" onClick={clearSelection}>
                      Clear
                    </button>
                  </div>
                  <input
                    type="search"
                    className="search-input"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Filter by ID, event, reason, status..."
                    aria-label="Filter shipments"
                  />
                </div>

                <div className="table-meta">
                  <span>
                    File: <strong>{datasetName}</strong> · Showing {filteredShipments.length} of{' '}
                    {shipments.length} rows
                  </span>
                  <span>
                    <strong>{selectedIds.length}</strong> selected for AI processing
                  </span>
                </div>

                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Select</th>
                        <th>Shipment ID</th>
                        <th>Tracking Event</th>
                        <th>Expected Reason</th>
                        <th>Expected Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredShipments.map((row) => {
                        const isSelected = selectedIds.includes(row.Shipment_ID);
                        return (
                          <tr
                            key={row.rowNumber + row.Shipment_ID}
                            className={isSelected ? 'row-selected' : ''}
                          >
                            <td>
                              <input
                                type="checkbox"
                                checked={isSelected}
                                onChange={() => toggleRowSelection(row.Shipment_ID)}
                                aria-label={`Select ${row.Shipment_ID}`}
                              />
                            </td>
                            <td>
                              <span className="shipment-id">{row.Shipment_ID}</span>
                            </td>
                            <td>{row.Tracking_Event}</td>
                            <td>
                              <span className={getReasonPillClass(row.Expected_Reason)}>
                                {row.Expected_Reason || '—'}
                              </span>
                            </td>
                            <td>
                              <span className={getStatusPillClass(row.Expected_Status)}>
                                {row.Expected_Status || '—'}
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </>
      )}

      {/* TAB 2: AI WORKFLOW & DRAFTS */}
      {activeTab === 'workflow' && (
        <div className="card">
          <div className="card-header">
            <div>
              <h2>AI Workflow &amp; Customer Drafts</h2>
              <p className="muted">
                Generate exception reasons, statuses, and editable customer drafts for human review.
              </p>
            </div>
            {shipments.length > 0 && (
              <button className="btn btn-outline-blue" onClick={handleDownloadProcessed}>
                Export Processed CSV
              </button>
            )}
          </div>

          <div className="alert alert-warning">
            <span>
              <strong>Human Review Required:</strong> Drafts are never sent automatically. Use synthetic data only and verify outputs before sharing.
            </span>
          </div>

          {shipments.length === 0 ? (
            <div className="empty-state">
              <p>No shipment dataset loaded yet.</p>
              <button className="btn btn-primary" onClick={() => setActiveTab('shipments')}>
                Go to 1. Shipments
              </button>
            </div>
          ) : (
            <>
              <div className="toolbar">
                <div className="toolbar-group">
                  <button className="btn" onClick={selectTwoRows} disabled={isRunning}>
                    Test with 2 rows
                  </button>
                  <button
                    className="btn btn-primary"
                    onClick={() => runFlashLiteOnSelected()}
                    disabled={isRunning}
                  >
                    {isRunning
                      ? 'Running...'
                      : `Run AI Workflow (${selectedIds.length} selected)`}
                  </button>
                  {shipments.some((r) => aiResults[r.Shipment_ID] && !aiResults[r.Shipment_ID].success) && (
                    <button
                      className="btn btn-outline-blue"
                      onClick={retryAllFailed}
                      disabled={isRunning}
                    >
                      Retry Failed (
                      {shipments.filter((r) => aiResults[r.Shipment_ID] && !aiResults[r.Shipment_ID].success).length}
                      )
                    </button>
                  )}
                </div>
                <span className="muted">
                  {Object.values(aiResults).filter((r) => r?.success).length} of {shipments.length} succeeded
                </span>
              </div>

              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Select</th>
                      <th>Shipment ID</th>
                      <th>AI Reason</th>
                      <th>AI Status</th>
                      <th>Customer Update Draft (Editable)</th>
                      <th>Time</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shipments.map((row) => {
                      const res = aiResults[row.Shipment_ID];
                      const isSelected = selectedIds.includes(row.Shipment_ID);
                      const draftValue =
                        editedDrafts[row.Shipment_ID] ?? res?.data?.customerUpdateDraft ?? '';
                      return (
                        <tr
                          key={row.Shipment_ID}
                          className={isSelected ? 'row-selected' : ''}
                        >
                          <td>
                            <input
                              type="checkbox"
                              checked={isSelected}
                              onChange={() => toggleRowSelection(row.Shipment_ID)}
                              disabled={isRunning}
                              aria-label={`Select ${row.Shipment_ID}`}
                            />
                          </td>
                          <td>
                            <span className="shipment-id">{row.Shipment_ID}</span>
                          </td>
                          <td>
                            {res?.success ? (
                              <span className={getReasonPillClass(res.data.exceptionReason)}>
                                {res.data.exceptionReason}
                              </span>
                            ) : res?.error ? (
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', alignItems: 'flex-start' }}>
                                <span className="pill pill-red">Requires Retry</span>
                                <span className="error-text" style={{ fontSize: '0.8rem' }}>
                                  {res.error}
                                </span>
                                <button
                                  className="btn btn-sm btn-outline-blue"
                                  onClick={() => retrySingleRow(row)}
                                  disabled={isRunning}
                                >
                                  Retry
                                </button>
                              </div>
                            ) : (
                              <span className="muted">Not run</span>
                            )}
                          </td>
                          <td>
                            {res?.success ? (
                              <span className={getStatusPillClass(res.data.shipmentStatus)}>
                                {res.data.shipmentStatus}
                              </span>
                            ) : (
                              '—'
                            )}
                          </td>
                          <td>
                            {res?.success ? (
                              <div className="draft-review-box">
                                <textarea
                                  className="draft-textarea"
                                  value={draftValue}
                                  onChange={(e) =>
                                    setEditedDrafts((prev) => ({
                                      ...prev,
                                      [row.Shipment_ID]: e.target.value,
                                    }))
                                  }
                                  aria-label={`Customer draft for ${row.Shipment_ID}`}
                                />
                                <div className="draft-actions">
                                  <span
                                    className={`pill ${
                                      res.data.humanReviewRequired ? 'pill-amber' : 'pill-green'
                                    }`}
                                  >
                                    {res.data.humanReviewRequired ? 'Needs Review' : 'Ready to Review'}
                                  </span>
                                  <button
                                    className="btn btn-sm"
                                    onClick={() => handleCopyDraft(row.Shipment_ID, draftValue)}
                                  >
                                    {copiedId === row.Shipment_ID ? 'Copied' : 'Copy Draft'}
                                  </button>
                                </div>
                              </div>
                            ) : (
                              '—'
                            )}
                          </td>
                          <td style={{ whiteSpace: 'nowrap' }}>
                            {res ? `${res.responseTimeMs} ms` : '—'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}

      {/* TAB 3: VALIDATION AUDIT */}
      {activeTab === 'validation' && (
        <div className="card">
          <div className="card-header">
            <div>
              <h2>Validation Audit</h2>
              <p className="muted">
                Compares expected values against AI or rule-based results (ignoring case and spaces). Untested rows are never marked as AI-tested.
              </p>
            </div>
            {shipments.length > 0 && (
              <button className="btn btn-primary" onClick={handleDownloadValidation}>
                Export Validation CSV
              </button>
            )}
          </div>

          {shipments.length === 0 ? (
            <div className="empty-state">
              <p>No shipment dataset loaded yet.</p>
              <button className="btn btn-primary" onClick={() => setActiveTab('shipments')}>
                Go to 1. Shipments
              </button>
            </div>
          ) : (
            <>
              <div className="toolbar">
                <button className="btn btn-outline-blue" onClick={handleRunRuleBasedOnUntested}>
                  Run Rule-Based Check on Untested Rows
                </button>
              </div>

              <div className="stats-grid">
                <div className="stat-box">
                  <div className="stat-label">AI-Tested Rows</div>
                  <div className="stat-value accent">
                    {aiEvalCount} / {totalShipments}
                  </div>
                </div>
                <div className="stat-box">
                  <div className="stat-label">Rule-Based / Untested</div>
                  <div className="stat-value">{nonAiCount}</div>
                </div>
                <div className="stat-box">
                  <div className="stat-label">AI Reason Accuracy</div>
                  <div className="stat-value success">
                    {aiEvalCount > 0 ? `${aiReasonAccPct.toFixed(1)}%` : '—'}
                  </div>
                </div>
                <div className="stat-box">
                  <div className="stat-label">AI Status Accuracy</div>
                  <div className="stat-value success">
                    {aiEvalCount > 0 ? `${aiStatusAccPct.toFixed(1)}%` : '—'}
                  </div>
                </div>
              </div>

              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Record ID</th>
                      <th>Source</th>
                      <th>Expected (Reason / Status)</th>
                      <th>Actual (Reason / Status)</th>
                      <th>Result</th>
                      <th>Error / Fix Notes</th>
                    </tr>
                  </thead>
                  <tbody>
                    {validationRows.map((r) => {
                      const bothCorrect = r.evaluated && r.Reason_Correct && r.Status_Correct;
                      return (
                        <tr key={r.Shipment_ID}>
                          <td>
                            <span className="shipment-id">{r.Shipment_ID}</span>
                          </td>
                          <td>
                            <span
                              className={`pill ${
                                r.sourceType === 'ai'
                                  ? 'pill-blue'
                                  : r.sourceType === 'rule_based'
                                  ? 'pill-amber'
                                  : r.sourceType === 'ai_error'
                                  ? 'pill-red'
                                  : ''
                              }`}
                            >
                              {r.sourceLabel}
                            </span>
                          </td>
                          <td>
                            <div>{r.Expected_Reason}</div>
                            <div className="muted" style={{ fontSize: '0.8rem' }}>
                              {r.Expected_Status}
                            </div>
                          </td>
                          <td>
                            <div>{r.Actual_Reason}</div>
                            <div className="muted" style={{ fontSize: '0.8rem' }}>
                              {r.Actual_Status}
                            </div>
                          </td>
                          <td>
                            {r.evaluated ? (
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                                <span
                                  className={`pill ${bothCorrect ? 'pill-green' : 'pill-red'}`}
                                >
                                  {bothCorrect ? 'Passed' : 'Failed'}
                                </span>
                                <span style={{ fontSize: '0.75rem', color: '#64748b' }}>
                                  Reason: {r.Reason_Correct ? 'TRUE' : 'FALSE'} · Status:{' '}
                                  {r.Status_Correct ? 'TRUE' : 'FALSE'}
                                </span>
                              </div>
                            ) : (
                              <span className="muted">Not tested</span>
                            )}
                          </td>
                          <td>
                            <input
                              type="text"
                              className="select-input"
                              style={{
                                width: '100%',
                                minWidth: '180px',
                                padding: '6px 9px',
                                fontSize: '0.8rem',
                              }}
                              value={r.note}
                              placeholder="Add error or fix note..."
                              aria-label={`Notes for ${r.Shipment_ID}`}
                              onChange={(e) =>
                                setAuditNotes((prev) => ({
                                  ...prev,
                                  [r.Shipment_ID]: e.target.value,
                                }))
                              }
                            />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}

      {/* TAB 4: RELIABILITY TEST */}
      {activeTab === 'reliability' && (
        <div className="card">
          <div className="card-header">
            <div>
              <h2>Reliability Test</h2>
              <p className="muted">
                Runs the same shipment record multiple times to measure response consistency (selected row only).
              </p>
            </div>
          </div>

          {shipments.length === 0 ? (
            <div className="empty-state">
              <p>No shipment dataset loaded yet.</p>
              <button className="btn btn-primary" onClick={() => setActiveTab('shipments')}>
                Go to 1. Shipments
              </button>
            </div>
          ) : (
            <>
              <div className="toolbar">
                <div className="toolbar-group">
                  <select
                    className="select-input"
                    value={relSelectedRow?.Shipment_ID || ''}
                    onChange={(e) => {
                      setRelShipmentId(e.target.value);
                      resetReliabilityTest();
                    }}
                    disabled={relIsRunning}
                    aria-label="Select shipment for reliability test"
                  >
                    {shipments.map((s) => (
                      <option key={s.Shipment_ID} value={s.Shipment_ID}>
                        {s.Shipment_ID} ({s.Expected_Reason} / {s.Expected_Status})
                      </option>
                    ))}
                  </select>

                  <label style={{ fontSize: '0.85rem', fontWeight: 600 }}>
                    Runs (1–10):{' '}
                    <input
                      type="number"
                      min={1}
                      max={10}
                      value={relTargetRuns}
                      onChange={(e) => {
                        const val = Math.min(10, Math.max(1, Number(e.target.value) || 1));
                        setRelTargetRuns(val);
                        setRelConfirmOpen(false);
                      }}
                      disabled={relIsRunning}
                      className="select-input"
                      style={{ width: '72px' }}
                    />
                  </label>
                </div>

                <div className="toolbar-group">
                  {!relIsRunning ? (
                    <>
                      {relRemainingCalls > 0 && (
                        <button
                          className="btn btn-primary"
                          onClick={() => setRelConfirmOpen(true)}
                        >
                          {relCallsAttempted > 0
                            ? `Resume Remaining (${relRemainingCalls} left)`
                            : 'Start Reliability Test'}
                        </button>
                      )}
                      {relCallsAttempted > 0 && (
                        <button className="btn" onClick={resetReliabilityTest}>
                          Reset
                        </button>
                      )}
                    </>
                  ) : (
                    <button
                      className="btn btn-danger"
                      onClick={handleStopReliability}
                      disabled={relStopRequested}
                    >
                      {relStopRequested ? 'Stopping...' : 'Stop Test'}
                    </button>
                  )}
                </div>
              </div>

              {relSelectedRow && (
                <div className="alert alert-info">
                  <span>
                    <strong>{relSelectedRow.Shipment_ID}:</strong> {relSelectedRow.Tracking_Event}
                  </span>
                </div>
              )}

              {relConfirmOpen && !relIsRunning && relRemainingCalls > 0 && (
                <div className="alert alert-warning">
                  <div style={{ width: '100%' }}>
                    <div style={{ marginBottom: '10px' }}>
                      <strong>Confirm Reliability Test:</strong> Run{' '}
                      <strong>{relRemainingCalls}</strong> test run(s) on{' '}
                      <strong>{relSelectedRow?.Shipment_ID}</strong>.
                    </div>
                    <div className="toolbar-group">
                      <button className="btn btn-primary" onClick={executeReliabilityRuns}>
                        Confirm &amp; Run ({relRemainingCalls})
                      </button>
                      <button className="btn" onClick={() => setRelConfirmOpen(false)}>
                        Cancel
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {relStatusMsg && (
                <div className="alert alert-info" role="status">
                  {relIsRunning && <span className="spinner" aria-hidden="true" />}
                  <span>{relStatusMsg}</span>
                </div>
              )}

              {(relCompletedRuns.length > 0 || relFailedRuns.length > 0) && (
                <div className="stats-grid">
                  <div className="stat-box">
                    <div className="stat-label">Completed Runs</div>
                    <div className="stat-value success">{relCompletedRuns.length}</div>
                  </div>
                  <div className="stat-box">
                    <div className="stat-label">Failed Runs</div>
                    <div className="stat-value error">{relFailedRuns.length}</div>
                  </div>
                  <div className="stat-box">
                    <div className="stat-label">Consistency</div>
                    <div className="stat-value accent">
                      {relConsistencyPct !== null ? `${relConsistencyPct.toFixed(1)}%` : '—'}
                    </div>
                  </div>
                </div>
              )}

              {relCompletedRuns.length > 0 && (
                <>
                  <h3>Completed Runs ({relCompletedRuns.length})</h3>
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Run</th>
                          <th>Exception Reason</th>
                          <th>Shipment Status</th>
                          <th>Response Time</th>
                        </tr>
                      </thead>
                      <tbody>
                        {relCompletedRuns.map((r) => (
                          <tr key={r.runNumber}>
                            <td>
                              <strong>Run {r.runNumber}</strong>
                            </td>
                            <td>
                              <span className={getReasonPillClass(r.exceptionReason)}>
                                {r.exceptionReason}
                              </span>
                            </td>
                            <td>
                              <span className={getStatusPillClass(r.shipmentStatus)}>
                                {r.shipmentStatus}
                              </span>
                            </td>
                            <td>{r.responseTimeMs} ms</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}

              {relFailedRuns.length > 0 && (
                <>
                  <h3 className="error-text">Failed Runs ({relFailedRuns.length})</h3>
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Run</th>
                          <th>Error</th>
                          <th>Response Time</th>
                        </tr>
                      </thead>
                      <tbody>
                        {relFailedRuns.map((r) => (
                          <tr key={r.runNumber}>
                            <td>
                              <strong>Run {r.runNumber}</strong>
                            </td>
                            <td className="error-text">{r.error}</td>
                            <td>{r.responseTimeMs} ms</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
