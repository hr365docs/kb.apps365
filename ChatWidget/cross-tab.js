// Encrypted cross-tab checkpoints and initial visibility for newly opened tabs.
const ACTIVE_KEY = "cw-shared-active-v1";
const THREAD_PREFIX = "cw-shared-thread-v1:";
const CHANNEL_NAME = "cw-chat-tabs-v1";
const MAX_AGE_MS = 60000;
const tabId = crypto.randomUUID();
let channel;
let started = false;
let onRecord;
let getCurrentRecord;
let publicationClock = 0;
let initialRequestId;
const initialReplies = new Map();
const candidates = new Map();
const streamLocks = new Map();

function valid(record) {
  return record?.version === 1 && typeof record.threadId === "string" &&
    (record.viewOnly === true ? record.threadId === "" && record.encrypted === "" : record.threadId.length > 0) &&
    typeof record.publisher === "string" && record.publisher.length <= 128 &&
    record.threadId.length <= 512 && typeof record.encrypted === "string" && record.encrypted.length <= 1500000 &&
    typeof record.isOpen === "boolean" && Number.isFinite(record.updatedAt) &&
    record.updatedAt <= Date.now() + 5000 && Date.now() - record.updatedAt < MAX_AGE_MS;
}

function read(key) {
  try { const value = JSON.parse(localStorage.getItem(key) || "null"); return valid(value) ? value : null; }
  catch { return null; }
}

function receive(record) {
  if (!valid(record) || record.publisher === tabId) return;
  const key = `${record.threadId}:${record.publisher}`;
  const previous = candidates.get(key);
  if (previous && previous.updatedAt >= record.updatedAt) return;
  candidates.set(key, record);
  if (onRecord) void Promise.resolve(onRecord(record)).catch(() => {});
}

export function initializeCrossTab({ onUpdate, currentRecord } = {}) {
  if (onUpdate) onRecord = onUpdate;
  if (currentRecord) getCurrentRecord = currentRecord;
  if (started) return;
  started = true;
  if (typeof BroadcastChannel === "function") {
    channel = new BroadcastChannel(CHANNEL_NAME);
    channel.onmessage = ({ data }) => {
      if (data?.type === "state") {
        receive(data.record);
        if (initialRequestId && data.replyTo === initialRequestId && valid(data.record)) {
          initialReplies.set(data.record.publisher, data.record);
        }
      }
      if (data?.type === "request-state") {
        void Promise.resolve(getCurrentRecord?.()).then((record) => {
          if (valid(record)) channel.postMessage({ type: "state", record, replyTo: data.requestId });
        }).catch(() => {});
      }
    };
  }
  window.addEventListener("storage", (event) => {
    if (!event.key?.startsWith(THREAD_PREFIX) || !event.newValue) return;
    try { receive(JSON.parse(event.newValue)); } catch { /* Ignore unrelated/corrupt storage. */ }
  });
  window.addEventListener("pagehide", releaseBotStreams);
}

export function publishSharedCheckpoint(encrypted, threadId, isOpen) {
  if (!encrypted || !threadId) return null;
  publicationClock = Math.max(Date.now(), publicationClock + 1);
  const record = { version: 1, publisher: tabId, threadId, encrypted, isOpen: !!isOpen, updatedAt: publicationClock };
  try {
    localStorage.setItem(THREAD_PREFIX + threadId, JSON.stringify(record));
    // Keep the newest actively used chat as the default for a newly opened tab.
    const active = read(ACTIVE_KEY);
    if (!active || document.hasFocus() || active.publisher === tabId) localStorage.setItem(ACTIVE_KEY, JSON.stringify(record));
  } catch { /* Broadcast still works when persistent storage is unavailable. */ }
  channel?.postMessage({ type: "state", record });
  return record;
}

// Empty New Conversation screens have no thread or encrypted transcript to share.
// Only live startup replies use this visibility record; it never becomes a chat.
export function publishSharedView(isOpen) {
  publicationClock = Math.max(Date.now(), publicationClock + 1);
  const record = { version: 1, publisher: tabId, threadId: "", encrypted: "", viewOnly: true,
    isOpen: !!isOpen, updatedAt: publicationClock };
  try {
    const active = read(ACTIVE_KEY);
    if (!active || document.hasFocus() || active.publisher === tabId) localStorage.setItem(ACTIVE_KEY, JSON.stringify(record));
  } catch { /* Live BroadcastChannel replies still work without storage. */ }
  return record;
}

export async function getInitialSharedCheckpoint() {
  initializeCrossTab();
  const active = read(ACTIVE_KEY);
  initialReplies.clear();
  initialRequestId = crypto.randomUUID();
  channel?.postMessage({ type: "request-state", requestId: initialRequestId });
  // Give already-open tabs an opportunity to supply a newer checkpoint.
  if (channel) await new Promise((resolve) => setTimeout(resolve, 250));
  // Persistent checkpoints alone do not prove another tab is still running.
  // Only a reply to this startup request may restore a shared conversation.
  const records = [...initialReplies.values()].filter(valid);
  initialRequestId = undefined;
  // Follow the active source tab, including its closed state. Another tab's
  // older open checkpoint must not override a deliberate close in the source.
  const source = active && records.filter((record) => record.publisher === active.publisher);
  return (source?.length ? source : records)
    .sort((a, b) => b.updatedAt - a.updatedAt)[0] || null;
}

// Explicit credential recovery may inspect an older encrypted checkpoint. This
// must not affect the live-peer-only rule for automatically opening the widget.
export function readSavedSharedCheckpoint(threadId) {
  try {
    const record = JSON.parse(localStorage.getItem(THREAD_PREFIX + threadId) || "null");
    return record?.version === 1 && record.threadId === threadId &&
      typeof record.encrypted === "string" && record.encrypted.length <= 1500000 ? record : null;
  } catch { return null; }
}

export async function acquireBotStream(conversationId) {
  if (!conversationId || !navigator.locks?.request) return true;
  if (streamLocks.has(conversationId)) return streamLocks.get(conversationId).ready;
  let decide;
  const ready = new Promise((resolve) => { decide = resolve; });
  const entry = { ready, release: null };
  streamLocks.set(conversationId, entry);
  void navigator.locks.request(`cw-bot-stream:${conversationId}`, { ifAvailable: true }, async (lock) => {
    if (!lock) { decide(false); return; }
    await new Promise((release) => { entry.release = release; decide(true); });
  }).catch(() => decide(false));
  return ready;
}

export function releaseBotStreams() {
  for (const entry of streamLocks.values()) {
    // Also release a lock whose request callback has not run yet.
    void entry.ready.then(() => entry.release?.());
  }
  streamLocks.clear();
}
