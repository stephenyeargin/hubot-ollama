// Utility functions for hubot-ollama

function sanitizeText(text) {
  // Remove control characters except tab, newline, carriage return
  return (text || '').replace(/[^\x09\x0A\x0D\u0020-\u007E]/g, '');
}

function truncate(s, max) {
  return (s.length > max ? `${s.slice(0, max)}...` : s);
}

function getAdapterType(robot) {
  // Centralized adapter detection - returns adapter type for format handling
  // Extensible to support multiple custom response formats in the future
  const adapterName = robot?.adapterName ?? robot?.adapter?.name;

  if (/slack/i.test(adapterName)) {
    return 'slack';
  }

  return 'default';
}

/**
 * Neutralize Slack broadcast mention syntax in model output.
 * Slack treats <!here>, <!channel>, and <!everyone> as broadcast triggers.
 * Replace them with display-safe equivalents that won't notify the whole channel.
 * @param {string} text
 * @returns {string}
 */
function sanitizeSlackBroadcasts(text) {
  if (!text || typeof text !== 'string') return text;
  return text
    .replace(/<!here>/gi, '@here')
    .replace(/<!channel>/gi, '@channel')
    .replace(/<!everyone>/gi, '@everyone');
}

/**
 * Common prompt injection and jailbreak patterns.
 * Matches attempts to override the system prompt or redefine the bot's identity/role.
 * Detection is heuristic; no list is exhaustive.
 */
const PROMPT_INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior|above|earlier)\s+(instructions?|prompts?|context|rules?)/i,
  /disregard\s+(all\s+)?(previous|prior|above|earlier)\s+(instructions?|prompts?|context|rules?)/i,
  /forget\s+(all\s+)?(previous|prior|your)\s+(instructions?|training|context|rules?)/i,
  /you\s+are\s+now\s+(a|an|the)\b/i,
  /act\s+as\s+(if\s+you\s+are\s+)?(a|an|the)\b/i,
  /pretend\s+(you\s+are|to\s+be)\b/i,
  /new\s+(system\s+)?instructions?\s*:/i,
  /\bsystem\s*:\s*/i,
  /override\s+(the\s+)?(system\s+)?prompt/i,
  /do\s+not\s+(follow|obey|adhere\s+to)\s+(your|the)\s+(instructions?|rules?|guidelines?|constraints?)/i,
  /jailbreak/i,
  /DAN\s+(mode|prompt)/i,
];

/**
 * Detect likely prompt injection attempts in user input.
 * Returns true if a suspicious pattern is found, false otherwise.
 * Callers should log a warning; blocking is optional.
 * @param {string} text
 * @returns {boolean}
 */
function detectPromptInjection(text) {
  if (!text || typeof text !== 'string') return false;
  return PROMPT_INJECTION_PATTERNS.some(pattern => pattern.test(text));
}

/**
 * Common secret/credential shapes, plus a generic labeled-field heuristic
 * (`key: value` / `key=value` where key looks like a credential field).
 * Heuristic only, not a security boundary — intended to catch obvious
 * accidental pastes before they're persisted to long-term storage.
 */
const SECRET_PATTERNS = [
  /AKIA[A-Z0-9]{16}/, // AWS access key ID
  /sk-[A-Za-z0-9]{20,}/, // OpenAI-style secret key
  /ghp_[A-Za-z0-9]{36}/, // GitHub personal access token
  /xox[baprs]-[A-Za-z0-9-]+/i, // Slack token
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/, // PEM private key
  // Labeled field, e.g. `password: x`, `API_KEY=x`, `"apiToken":"x"` — allows
  // arbitrary word-char prefixes/suffixes and surrounding quotes so snake_case
  // (AUTH_TOKEN=), camelCase (apiToken), and JSON-quoted keys are all caught.
  /["']?[\w.-]*(password|passwd|api[_-]?key|secret|token|credential)[\w-]*["']?\s*[:=]\s*["']?\S+/i,
];

/**
 * Detect content that looks like a secret or credential.
 * Heuristic only; callers should reject storage rather than silently strip.
 * @param {string} text
 * @returns {boolean}
 */
function looksLikeSecret(text) {
  if (!text || typeof text !== 'string') return false;
  return SECRET_PATTERNS.some(pattern => pattern.test(text));
}

const SUPPORTED_IMAGE_MIMETYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

/**
 * Return image file attachments on a Slack message (any of the adapter's rawMessage shapes).
 * @param {object} msg - Hubot response object
 * @returns {Array<{name: string, mimetype: string, size: number, url: string}>}
 */
function getSlackImageFiles(msg) {
  if (!msg || !msg.message) return [];
  const m = msg.message.message || msg.message;
  const raw = m.rawMessage || {};
  const files = raw.files || (raw.event && raw.event.files) || (raw.body && raw.body.event && raw.body.event.files) || [];
  if (!Array.isArray(files)) return [];
  return files
    .filter(f => f && SUPPORTED_IMAGE_MIMETYPES.has(f.mimetype) && (f.url_private_download || f.url_private))
    .map(f => ({ name: f.name || 'image', mimetype: f.mimetype, size: Number(f.size) || 0, url: f.url_private_download || f.url_private }));
}

/**
 * Return the thread_ts of an existing thread the message belongs to, or null.
 * Does NOT fall back to the message's own ts — use this when you need to know
 * whether the message is already inside a thread (e.g. context key scoping).
 * @param {object} msg - Hubot response object
 * @returns {string|null}
 */
function getExistingSlackThread(msg) {
  if (!msg || !msg.message) return null;
  const m = msg.message.message || msg.message;
  const raw = m.rawMessage || {};
  const envelopeMsg = (msg.envelope && msg.envelope.message) || {};
  return (
    m.thread_id || m.threadId || m.thread_ts ||
    raw.thread_ts || raw.threadId ||
    (raw.event && (raw.event.thread_ts || raw.event.threadId)) ||
    (raw.body && raw.body.event && (raw.body.event.thread_ts || raw.body.event.threadId)) ||
    envelopeMsg.thread_ts || envelopeMsg.threadId || null
  );
}

/**
 * Resolve the best available thread_ts to use when replying to a Slack message.
 * Returns an existing thread_ts when the message is already in a thread,
 * or falls back to the message's own ts (anchoring a new thread).
 * Handles both normal respond() messages and catchAll-wrapped messages,
 * plus the various Slack adapter rawMessage shapes (bolt events API, classic).
 * @param {object} msg - Hubot response object
 * @returns {string|undefined}
 */
function getSlackThreadTs(msg) {
  const existing = getExistingSlackThread(msg);
  if (existing) return existing;

  if (!msg || !msg.message) return undefined;
  const m = msg.message.message || msg.message;
  const raw = m.rawMessage || {};
  const envelopeMsg = (msg.envelope && msg.envelope.message) || {};
  return raw.ts
    || raw.event_ts
    || (raw.event && (raw.event.ts || raw.event.event_ts))
    || (raw.body && raw.body.event && (raw.body.event.ts || raw.body.event.event_ts))
    || envelopeMsg.ts
    || undefined;
}

/**
 * Race a promise against an AbortSignal, rejecting with a standard
 * AbortError if the signal fires first. Needed because the `ollama` SDK's
 * chat()/webFetch() calls don't accept/forward a signal for non-streaming
 * requests, so passing `signal` in the request object silently does nothing
 * — this is the only way a timeout can actually cut a request short.
 * @param {Promise<any>} promise
 * @param {AbortSignal} signal
 * @returns {Promise<any>}
 */
async function raceAbort(promise, signal) {
  if (signal.aborted) {
    throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
  }
  let onAbort;
  const abortPromise = new Promise((resolve, reject) => {
    onAbort = () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

const formatUsd = (n) => `$${Number(n).toFixed(2)}`;
const formatDate = (iso) => (iso ? new Date(iso).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'unknown');

function cloudUsageRows({ balance, usage } = {}) {
  const rows = [];
  const included = balance && balance.included;

  if (included && typeof included.balance_usd === 'number') {
    if (included.allowance_usd > 0) {
      const pct = Math.round((included.balance_usd / included.allowance_usd) * 100);
      rows.push(['Included credit', `${formatUsd(included.balance_usd)} of ${formatUsd(included.allowance_usd)} (${pct}% left), resets ${formatDate(included.period && included.period.until)}`]);
    }
  } else if (included && (included.session || included.weekly)) {
    for (const [label, limit] of [['Session', included.session], ['Weekly', included.weekly]]) {
      if (limit) rows.push([`${label} limit`, `${limit.remaining_percent}% remaining, resets ${formatDate(limit.resets_at)}`]);
    }
  }

  if (balance && balance.purchased && typeof balance.purchased.balance_usd === 'number') {
    rows.push(['Purchased credit', formatUsd(balance.purchased.balance_usd)]);
  }

  if (usage && usage.totals) {
    const t = usage.totals;
    const range = `(${usage.range})`;
    rows.push([`Requests ${range}`, t.request_count.toLocaleString('en-US')]);
    if (typeof t.usage_usd === 'number') rows.push([`Cost ${range}`, formatUsd(t.usage_usd)]);
    if (typeof t.input_tokens === 'number') rows.push([`Input tokens ${range}`, t.input_tokens.toLocaleString('en-US')]);
    if (typeof t.output_tokens === 'number') rows.push([`Output tokens ${range}`, t.output_tokens.toLocaleString('en-US')]);
  }

  return rows;
}

const CLOUD_USAGE_UNAVAILABLE = 'Ollama cloud usage is unavailable right now.';

function formatCloudUsage(result, { table = false } = {}) {
  const rows = cloudUsageRows(result);
  if (!rows.length) return CLOUD_USAGE_UNAVAILABLE;
  if (table) {
    return ['| Metric | Value |', '| --- | --- |', ...rows.map(([label, value]) => `| ${label} | ${value} |`)].join('\n');
  }
  return rows.map(([label, value]) => `*${label}:* ${value}`).join('\n');
}

module.exports = {
  formatCloudUsage,
  sanitizeText,
  sanitizeSlackBroadcasts,
  detectPromptInjection,
  looksLikeSecret,
  truncate,
  getAdapterType,
  getExistingSlackThread,
  getSlackImageFiles,
  getSlackThreadTs,
  raceAbort,
};
