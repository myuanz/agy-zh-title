/**
 * Auto ZH Title — Pure single-sidecar backend.
 *
 * 1. Polls local `ConversationService/ListConversations` every 2.5s (< 2ms over loopback)
 *    to detect newly created desktop conversations, generates a concise Chinese title via
 *    `agy --model <selected> -p` (strictly using the selected model with no fallback),
 *    and writes it back via `ConversationService/UpdateConversation`.
 *    Also automatically restores the Chinese title if Antigravity's built-in English
 *    auto-titler overwrites `annotations.title` at the end of turn 1.
 * 2. Serves the AUX_PANE settings UI for model selection, history inspection, and live tests.
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readSync, closeSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const { SidecarApp, Response } = await import('sidecar_sdk').catch(() =>
  import(
    pathToFileURL(join(homedir(), '.gemini/antigravity/lib/node_modules/sidecar_sdk/index.mjs')).href
  )
);

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_DATA_DIR = join(homedir(), '.gemini/antigravity');
const DATA_DIR = join(APP_DATA_DIR, 'plugin_data/agy-zh-title');
const CONFIG_FILE = join(DATA_DIR, 'config.json');
const HISTORY_FILE = join(DATA_DIR, 'history.jsonl');
const DEFAULT_MODEL = 'gpt-oss-120b-medium';
const MAX_HISTORY = 50;
const POLL_INTERVAL_MS = 2500;
const NEW_CONV_WINDOW_MS = 10 * 60 * 1000; // Only consider conversations created within 10m (and after boot - 60s)
const NO_STORE = { 'Cache-Control': 'no-store' };

const bootCutoffMs = Date.now() - 60_000;
let cachedModels = null;
let cachedModelsAt = 0;

// ---------- Config & History ----------
function loadConfig() {
  const cfg = { enabled: true, model: DEFAULT_MODEL };
  try {
    if (existsSync(CONFIG_FILE)) {
      const parsed = JSON.parse(readFileSync(CONFIG_FILE, 'utf-8'));
      if (typeof parsed.enabled === 'boolean') cfg.enabled = parsed.enabled;
      if (typeof parsed.model === 'string' && parsed.model.trim()) cfg.model = parsed.model.trim();
    }
  } catch {
    // use defaults
  }
  return cfg;
}

function saveConfig(next) {
  const cur = loadConfig();
  const merged = {
    enabled: typeof next.enabled === 'boolean' ? next.enabled : cur.enabled,
    model:
      typeof next.model === 'string' && next.model.trim() ? next.model.trim() : cur.model,
  };
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(CONFIG_FILE, JSON.stringify(merged, null, 2) + '\n', 'utf-8');
  return merged;
}

function loadHistory(limit = 30) {
  try {
    if (!existsSync(HISTORY_FILE)) return [];
    const lines = readFileSync(HISTORY_FILE, 'utf-8')
      .split('\n')
      .filter((l) => l.trim());
    return lines
      .slice(-limit)
      .reverse()
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function appendHistory(entry) {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    const existing = existsSync(HISTORY_FILE)
      ? readFileSync(HISTORY_FILE, 'utf-8')
          .split('\n')
          .filter((l) => l.trim())
      : [];
    existing.push(JSON.stringify(entry));
    const trimmed = existing.slice(-MAX_HISTORY);
    writeFileSync(HISTORY_FILE, trimmed.join('\n') + '\n', 'utf-8');
  } catch {
    // ignore fs errors
  }
}

// ---------- Models & Title Generation ----------
async function fetchModels(force = false) {
  if (!force && cachedModels && Date.now() - cachedModelsAt < 60_000) {
    return cachedModels;
  }
  const { stdout } = await execFileAsync('agy', ['models'], {
    timeout: 20_000,
    cwd: '/tmp',
  });
  const models = [];
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('Fetching ')) continue;
    const parts = line.split('\t');
    if (parts.length >= 2) {
      models.push({ id: parts[0].trim(), label: parts.slice(1).join(' ').trim() });
    } else if (/^[a-z0-9._-]+$/i.test(line)) {
      models.push({ id: line, label: line });
    }
  }
  cachedModels = models;
  cachedModelsAt = Date.now();
  return models;
}

function cleanTitle(raw) {
  const lines = String(raw || '')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!lines.length) return '';
  let candidate = lines[lines.length - 1].length <= 24 ? lines[lines.length - 1] : lines[0];
  candidate = candidate.replace(/^(标题|Title)\s*[:：]\s*/i, '');
  candidate = candidate
    .replace(/^[\s"'“”‘’《》【】\[\]()*#]+|[\s"'“”‘’《》【】\[\]()*#。，,.;；!！?？]+$/g, '')
    .replace(/\s+/g, ' ');
  return candidate.slice(0, 20).trim();
}

async function generateTitle(userPrompt, model) {
  const prompt =
    '请根据下面用户的第一条消息，生成一个简短的中文会话标题。\n' +
    '要求：\n' +
    '1. 4到10个汉字，准确概括主题\n' +
    '2. 只输出标题本身，不要加引号、书名号、标点符号、前缀或任何解释\n\n' +
    `用户消息：\n${String(userPrompt || '').slice(0, 1200)}`;

  const env = { ...process.env };
  delete env.ANTIGRAVITY_CONVERSATION_ID;

  const t0 = Date.now();
  const { stdout } = await execFileAsync(
    'agy',
    [
      '--model',
      model,
      '--disable-slash-commands',
      '--output-format',
      'text',
      '--print-timeout',
      '45s',
      '-p',
      prompt,
    ],
    { timeout: 55_000, cwd: '/tmp', env }
  );
  return {
    title: cleanTitle(stdout),
    elapsedMs: Date.now() - t0,
    model,
  };
}

// ---------- ConversationService RPC ----------
function getLsCredentials() {
  const lsAddr = (process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!lsAddr || !csrf) {
    throw new Error('missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN in sidecar env');
  }
  return { lsAddr, csrf };
}

async function callConversationService(method, body) {
  const { lsAddr, csrf } = getLsCredentials();
  const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrf,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}${txt ? ': ' + txt.slice(0, 160) : ''}`);
  }
  return res.json();
}

function readFirstPromptFromTranscript(conversationId) {
  const transcriptPath = join(
    APP_DATA_DIR,
    'brain',
    conversationId,
    '.system_generated/logs/transcript.jsonl'
  );
  if (!existsSync(transcriptPath)) return '';
  let fd;
  try {
    fd = openSync(transcriptPath, 'r');
    const buf = Buffer.alloc(16384);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead <= 0) return '';
    const head = buf.subarray(0, bytesRead).toString('utf-8');
    for (const line of head.split('\n')) {
      if (!line.trim()) continue;
      try {
        const step = JSON.parse(line);
        if (step.type === 'USER_INPUT' && typeof step.content === 'string') {
          const m = step.content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
          const extracted = (m ? m[1] : step.content).trim();
          if (extracted) return extracted;
        }
      } catch {
        // partial line or non-JSON
      }
    }
  } catch {
    // ignore
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
  return '';
}

// ---------- Conversation Watcher Loop ----------
// convId -> { title: string, restoreCount: number }
const titledMap = new Map();
for (const item of loadHistory(MAX_HISTORY)) {
  if (item.ok && item.conversationId && item.title) {
    titledMap.set(item.conversationId, { title: item.title, restoreCount: 0 });
  }
}
const inFlightSet = new Set();
const skippedOrFailedSet = new Set();

const CJK_RE = /[\u4e00-\u9fff]/;

async function titleNewConversation(convId, userPrompt) {
  const cfg = loadConfig();
  if (!cfg.enabled) return;

  inFlightSet.add(convId);
  const t0 = Date.now();
  try {
    const { title, elapsedMs } = await generateTitle(userPrompt, cfg.model);
    if (!title) {
      skippedOrFailedSet.add(convId);
      appendHistory({
        ts: Date.now(),
        conversationId: convId,
        model: cfg.model,
        ok: false,
        title: '',
        error: 'empty model output',
        elapsedMs,
        promptPreview: userPrompt.slice(0, 60),
      });
      return;
    }

    await callConversationService('UpdateConversation', {
      conversationId: convId,
      annotations: { title },
    });

    titledMap.set(convId, { title, restoreCount: 0 });
    appendHistory({
      ts: Date.now(),
      conversationId: convId,
      model: cfg.model,
      ok: true,
      title,
      error: '',
      elapsedMs: Date.now() - t0,
      promptPreview: userPrompt.slice(0, 60),
    });
  } catch (err) {
    skippedOrFailedSet.add(convId);
    appendHistory({
      ts: Date.now(),
      conversationId: convId,
      model: cfg.model,
      ok: false,
      title: '',
      error: String(err?.stderr || err?.message || err).slice(0, 240),
      elapsedMs: Date.now() - t0,
      promptPreview: userPrompt.slice(0, 60),
    });
  } finally {
    inFlightSet.delete(convId);
  }
}

let pollBusy = false;
async function pollConversations() {
  if (pollBusy) return;
  const cfg = loadConfig();
  if (!cfg.enabled) return;

  pollBusy = true;
  try {
    const data = await callConversationService('ListConversations', {
      pageSize: 6,
      parentConversationId: '',
      includeArchived: false,
    });
    const list = Array.isArray(data?.conversations) ? data.conversations : [];
    const now = Date.now();

    for (const conv of list) {
      const id = conv?.id;
      if (!id || inFlightSet.has(id)) continue;
      if (conv?.metadata?.parentConversationId) continue;

      const curTitle = (conv?.annotations?.title || '').trim();

      // Case A: Already titled by us -> restore if overwritten by built-in English auto-titler
      if (titledMap.has(id)) {
        const record = titledMap.get(id);
        if (record.restoreCount < 3 && (!curTitle || !CJK_RE.test(curTitle))) {
          record.restoreCount += 1;
          await callConversationService('UpdateConversation', {
            conversationId: id,
            annotations: { title: record.title },
          }).catch(() => {});
        }
        continue;
      }

      // Case B: Brand-new conversation check
      if (skippedOrFailedSet.has(id)) continue;

      const createdMs = Date.parse(conv?.metadata?.createTime || '');
      if (!Number.isFinite(createdMs)) continue;
      if (createdMs < bootCutoffMs || now - createdMs > NEW_CONV_WINDOW_MS) {
        skippedOrFailedSet.add(id);
        continue;
      }

      // If user or automation already set a Chinese title, respect it
      if (curTitle && CJK_RE.test(curTitle)) {
        skippedOrFailedSet.add(id);
        continue;
      }

      const firstPrompt =
        readFirstPromptFromTranscript(id) || (conv?.state?.summary || '').trim();
      if (!firstPrompt) continue; // Wait until first prompt arrives

      titleNewConversation(id, firstPrompt);
    }
  } catch {
    // ignore transient LS errors
  } finally {
    pollBusy = false;
  }
}

setInterval(pollConversations, POLL_INTERVAL_MS).unref();
pollConversations();

// ---------- Sidecar HTTP App ----------
const app = new SidecarApp();

app.page('/', () =>
  new Response(readFileSync(join(__dirname, 'index.html'), 'utf-8'), {
    contentType: 'text/html; charset=utf-8',
    headers: NO_STORE,
  })
);

app.api('/api/config', () => loadConfig(), 'GET');

app.api('/api/config', (data) => saveConfig(data || {}), 'POST');

app.api(
  '/api/models',
  async (data) => {
    try {
      const force = data?.refresh === '1' || data?.refresh === 'true';
      const models = await fetchModels(force);
      return { ok: true, models };
    } catch (err) {
      return { ok: false, error: err?.message || String(err), models: [] };
    }
  },
  'GET'
);

app.api('/api/history', () => ({ items: loadHistory(30) }), 'GET');

app.api(
  '/api/test',
  async (data) => {
    const text = typeof data?.prompt === 'string' ? data.prompt.trim() : '';
    const model =
      typeof data?.model === 'string' && data.model.trim() ? data.model.trim() : loadConfig().model;
    if (!text) return { ok: false, error: '请输入测试消息' };
    try {
      const res = await generateTitle(text, model);
      return { ok: Boolean(res.title), ...res, error: res.title ? '' : '模型返回为空' };
    } catch (err) {
      return { ok: false, model, error: err?.stderr || err?.message || String(err) };
    }
  },
  'POST'
);

app.run();
