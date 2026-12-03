// Wire v1: scoped worker credentials, outbound requests only, no automatic retries.
function connection(settings) {
  let url;
  try { url = new URL(settings.gatewayUrl); } catch {
    throw new Error('Relay has not finished connecting this browser. Open the account from Relay again to retry.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Gateway address must be HTTP or HTTPS without credentials, query or fragment.');
  }
  // The worker id is not required to read health: the token identifies the worker, and a
  // successful read replaces any typed id with the one the token actually belongs to.
  if (typeof settings.gatewayToken !== 'string' || !settings.gatewayToken.trim()) {
    throw new Error('Set the Gateway worker token.');
  }
  if (typeof settings.gatewayWorkerId === 'string' && settings.gatewayWorkerId.length > 120) {
    throw new Error('Gateway worker ID must be at most 120 characters.');
  }
  return url.href.replace(/\/+$/, '');
}
async function request(settings, path, { json, body, timeoutMs = 20000, idle = false } = {}) {
  const base = connection(settings);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(base + path, {
      method: json !== undefined || body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${settings.gatewayToken}`, ...(json === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: json === undefined ? body : JSON.stringify(json),
      credentials: 'omit', redirect: 'error', cache: 'no-store', signal: controller.signal,
    });
    if (response.status === 204 && idle) return null;
    // Never echo untrusted server bodies: they may contain rejected credentials.
    if (!response.ok) {
      const error = new Error(`Gateway request failed (${response.status}).`);
      error.status = response.status;
      throw error;
    }
    let result;
    try { result = await response.json(); } catch { throw new Error('Gateway returned unreadable JSON.'); }
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Gateway returned an invalid response.');
    return result;
  } finally { clearTimeout(timer); }
}
function accepted(result) {
  if (result?.ok !== true || result.ignored === true) throw new Error('Gateway did not accept this answer; retained for review.');
  return result;
}
export async function claimImageJob(settings, telemetry, account = null, quote = null) {
  const result = await request(settings, '/api/workers/claim', { json: { workerId: settings.gatewayWorkerId, kind: 'image',
    ...(telemetry ? { telemetry } : {}), ...(account ? { account } : {}), ...(quote ? { quote } : {}) }, idle: true });
  if (result === null) return { job: null };
  if (result.job != null && (typeof result.job.jobId !== 'string' || !result.job.jobId)) throw new Error('Gateway claim returned a malformed job.');
  if (result.job == null && result.quoteRequired == null && !Object.hasOwn(result, 'job')) throw new Error('Gateway claim returned a malformed job.');
  return result;
}
export async function reportImageTelemetry(settings, telemetry, account = null) {
  return accepted(await request(settings, '/api/workers/telemetry', { json: { workerId: settings.gatewayWorkerId, kind: 'image', telemetry, ...(account ? { account } : {}) } }));
}
const jobPath = (jobId, action) => `/api/workers/jobs/${encodeURIComponent(jobId)}/${action}`;
export async function reportImageProgress(settings, jobId, phase, message = '') {
  return accepted(await request(settings, jobPath(jobId, 'progress'), { json: { phase, message } }));
}
export async function reportImageResult(settings, jobId, buffer, mediaType) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(mediaType)) throw new Error('Generated image has an unsupported type.');
  const body = new FormData();
  body.append('mediaType', mediaType);
  body.append('file', new Blob([buffer], { type: mediaType }), 'image');
  return accepted(await request(settings, jobPath(jobId, 'result'), { body, timeoutMs: 120000 }));
}
export async function reportImageFailure(settings, jobId, error, ambiguous = true) {
  return accepted(await request(settings, jobPath(jobId, 'fail'), { json: { error: String(error?.message || error || 'Worker failure').slice(0, 500), ambiguous: ambiguous !== false } }));
}
// Gateway's own answer, said in the words a person can act on. Only transport answers are
// translated; a settings error (bad address, missing token) keeps its own message.
export function gatewayFailureReason(error) {
  const status = Number(error?.status);
  if (status === 401 || status === 403) {
    return `Token refused (HTTP ${status}) — Gateway does not recognise this token. Copy it again from when the worker was paired, or pair a new worker.`;
  }
  if (status === 404) return 'Gateway answered HTTP 404 — browser workers are switched off in Gateway Studio KH (Settings → Browser workers).';
  if (status) return `Gateway answered HTTP ${status}; the Gateway window has the reason.`;
  if (error?.unreachable || error?.name === 'TypeError' || error?.name === 'AbortError') {
    return 'Gateway unreachable — network error or timeout. Is Gateway Studio KH running at that address?';
  }
  return error?.message || 'Gateway connection failed.';
}

// The token's authenticated identity is the worker id, so a health read reports it and the saved
// id is replaced with it rather than refused: a typed id that disagrees is the silent failure.
export async function testImageGateway(settings) {
  let health;
  try {
    health = await request(settings, '/api/workers/health', { timeoutMs: 8000 });
  } catch (error) {
    throw new Error(gatewayFailureReason(error));
  }
  if (health.ok !== true) throw new Error('Gateway health check failed: not ok.');
  if (health.kind !== 'image') throw new Error(`Gateway health check failed: this token belongs to a ${health.kind || 'different'} worker, not an image one.`);
  if (typeof health.workerId !== 'string' || !health.workerId.trim()) throw new Error('Gateway health check failed: no worker id.');
  if (!Number.isSafeInteger(health.maxResultBytes) || health.maxResultBytes <= 0) throw new Error('Gateway health check failed: invalid upload limit.');
  return health;
}
