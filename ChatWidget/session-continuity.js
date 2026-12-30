// Same-origin, same-tab navigation checkpoint. Conversation content stays encrypted.
import { state } from "./state.js";
import { encryptStorageValue, decryptStorageValue } from "./storage-api.js";
import { LIVE_SESSION_STORAGE_PREFIX } from "./config.js";
import { getInitialSharedCheckpoint, initializeCrossTab, publishSharedCheckpoint, publishSharedView } from "./cross-tab.js";
import { mergeBotAttachmentIds } from "./bot-attachments.js";
import { newerPageHistory } from "./page-history.js";
import { requestRecentConversations, saveRecentConversations } from "./recent-conversations.js";
import { confirmCustomerSession, ensureCustomerSession, liveApiFetch, recoverRejectedCustomerSession } from "./customer-session.js";

const CHECKPOINT_KEY = "cw-active-chat-v1";
const TRANSPORT_KEY = "cw-active-transport-v1";
const VIEW_KEY = "cw-widget-view-v1";
let restorePromise;
let writeVersion = 0;
let savedPlaintext = "";
let pendingWrite = Promise.resolve();
let restoredConversationId = "";
let restoredWatermark;
let bootstrapPromise;
let sharedReady = false;
const appliedShared = new Map();
let savedThreadId = "";
let currentSharedRecord;
let viewChangedExplicitly = false;

function isFreshSiteEntry() {
  const navigation = globalThis.performance?.getEntriesByType?.("navigation")?.[0];
  if (navigation?.type !== "navigate") return false;
  try {
    return !document.referrer || new URL(document.referrer).origin !== window.location.origin;
  } catch { return true; }
}

async function prepareFreshVisit(record) {
  if (!isFreshSiteEntry()) return;
  const encrypted = sessionStorage.getItem(CHECKPOINT_KEY);
  if (encrypted) {
    let saved;
    try { saved = JSON.parse(await decryptStorageValue(encrypted)); }
    catch { return; } // Preserve recovery data while the storage API is unavailable.
    const activeLive = [saved.liveConversation, saved.conversation]
      .some((conv) => ["pending", "assigned"].includes(conv?.liveAgent?.status));
    if (activeLive || (record && saved.conversation?.conversationId === record.threadId)) return;
    sessionStorage.removeItem(CHECKPOINT_KEY);
    sessionStorage.removeItem(TRANSPORT_KEY);
  }
  if (!viewChangedExplicitly) sessionStorage.removeItem(VIEW_KEY);
}

function sharedCredentials() {
  const threads = [state.currentConversation, state.botConversation, state.liveSession?.conversation, state.liveConversation].filter(Boolean);
  const sessions = threads.map((conv) => readJson(LIVE_SESSION_STORAGE_PREFIX + conv.conversationId)).filter(Boolean);
  const transport = state.botConversation && getDirectLineTransport(state.botConversation.conversationId);
  return { sessions, transport };
}

function importSharedCredentials(saved) {
  const ids = new Set([saved.conversation, saved.botConversation, saved.liveConversation].filter(Boolean).map((conv) => conv.conversationId));
  for (const session of saved.credentials?.sessions || []) {
    if (!ids.has(session?.conversationId) || typeof session.customerSessionToken !== "string") continue;
    const key = LIVE_SESSION_STORAGE_PREFIX + session.conversationId;
    if (!readJson(key)?.customerSessionToken) sessionStorage.setItem(key, JSON.stringify(session));
  }
  const transport = saved.credentials?.transport;
  const threadId = transport?.threadId || transport?.conversationId;
  if (transport && ids.has(threadId) && typeof transport.token === "string" && typeof transport.conversationId === "string") {
    sessionStorage.setItem(`${TRANSPORT_KEY}:${threadId}`, JSON.stringify(transport));
  }
  for (const id of ids) state.sharedThreads.add(id);
}

function publishCurrentCheckpoint() {
  const id = state.currentConversation?.conversationId || state.liveConversation?.conversationId;
  if (!id) return sharedReady || viewChangedExplicitly ? publishSharedView(state.isOpen) : null;
  const encrypted = sessionStorage.getItem(CHECKPOINT_KEY);
  if (!id || id !== savedThreadId || !encrypted) return null;
  // A failed restoration must not replace the last useful shared snapshot with
  // a transcript that no longer contains its original customer credential.
  const credential = readJson(LIVE_SESSION_STORAGE_PREFIX + id)?.customerSessionToken;
  if (!credential) return null;
  currentSharedRecord = publishSharedCheckpoint(encrypted, id, state.isOpen);
  return currentSharedRecord;
}

async function receiveSharedCheckpoint(record) {
  if (record.viewOnly === true) return;
  const versionKey = `${record.threadId}:${record.publisher}`;
  if (!sharedReady || (appliedShared.get(versionKey) || 0) >= record.updatedAt) return;
  appliedShared.set(versionKey, record.updatedAt);
  const saved = JSON.parse(await decryptStorageValue(record.encrypted));
  if ((appliedShared.get(versionKey) || 0) !== record.updatedAt) return;
  if (state.currentUserEmail && saved.email && state.currentUserEmail !== saved.email) return;
  importSharedCredentials(saved);
  const currentNewMessages = [];
  const targets = [...new Set([state.currentConversation, state.botConversation, state.liveConversation,
    state.liveSession?.conversation, ...state.conversations].filter(Boolean))];
  const rank = { none: 0, fallback: 1, pending: 1, assigned: 2, closed: 3 };
  for (const remote of [saved.conversation, saved.botConversation, saved.liveConversation].filter(Boolean)) {
    for (const target of targets.filter((conv) => conv.conversationId === remote.conversationId)) {
      const ids = new Set(target.messages.map((message) => message.id).filter(Boolean));
      for (const message of remote.messages || []) {
        if (message.id && ids.has(message.id) && message.attachments?.length) {
          mergeBotAttachmentIds(target.messages.find((m) => m.id === message.id), message);
        }
        if (!message.id || ids.has(message.id)) continue;
        ids.add(message.id);
        target.messages.push(message);
        if (target === state.currentConversation) currentNewMessages.push(message);
      }
      target.timestamp = Math.max(target.timestamp || 0, remote.timestamp || 0);
      if (remote.rating) target.rating = remote.rating;
      if (!target.spId && remote.spId) target.spId = remote.spId;
      if (remote.requiresExistingItem) target.requiresExistingItem = true;
      if (remote.preview) target.preview = remote.preview;
      target.pageUrl = newerPageHistory(target.pageUrl, remote.pageUrl);
      for (const key of ["userBrowser", "userOS", "userLocation"]) {
        if (!target[key] && remote[key]) target[key] = remote[key];
      }
      const remoteRank = rank[remote.liveAgent?.status] || 0;
      const targetRank = rank[target.liveAgent?.status] || 0;
      // After an agent left, the newer handover wins over a higher status; closed is final.
      const newer = remoteRank === 3 || targetRank === 3 ? 0 :
        (remote.liveAgent?.handovers || 0) - (target.liveAgent?.handovers || 0);
      if (newer > 0 || (newer === 0 && remoteRank >= targetRank)) target.liveAgent = remote.liveAgent || target.liveAgent;
    }
  }
  window.dispatchEvent(new CustomEvent("cw:shared-update", { detail: { messages: currentNewMessages } }));
}

export function bootstrapSharedConversation() {
  if (bootstrapPromise) return bootstrapPromise;
  bootstrapPromise = (async () => {
    initializeCrossTab({ onUpdate: receiveSharedCheckpoint, currentRecord: async () => {
      // Reply immediately with the last encrypted snapshot. An API round trip
      // must not make a new tab miss the source tab's current visibility.
      const current = publishCurrentCheckpoint();
      if (current) {
        void checkpointConversation();
        return current;
      }
      await checkpointConversation();
      const id = state.currentConversation?.conversationId || state.liveConversation?.conversationId;
      return currentSharedRecord?.threadId === id ? currentSharedRecord : null;
    } });
    requestRecentConversations({ freshVisit: isFreshSiteEntry() });
    const record = await getInitialSharedCheckpoint();
    await prepareFreshVisit(record);
    if (record?.viewOnly === true) {
      if (!viewChangedExplicitly && !sessionStorage.getItem(VIEW_KEY)) {
        sessionStorage.setItem(VIEW_KEY, JSON.stringify({ isOpen: record.isOpen, isExpanded: false }));
      }
    } else if (record) {
      const saved = JSON.parse(await decryptStorageValue(record.encrypted));
      if (!state.currentUserEmail || !saved.email || state.currentUserEmail === saved.email) {
        const localEncrypted = sessionStorage.getItem(CHECKPOINT_KEY);
        let localThreadId = "";
        if (localEncrypted) {
          try { localThreadId = JSON.parse(await decryptStorageValue(localEncrypted)).conversation?.conversationId || ""; } catch { /* Keep local recovery independent. */ }
        }
        if (!localEncrypted || localThreadId === record.threadId) {
          importSharedCredentials(saved);
          sessionStorage.setItem(CHECKPOINT_KEY, record.encrypted);
          if (!sessionStorage.getItem(VIEW_KEY)) sessionStorage.setItem(VIEW_KEY, JSON.stringify({ isOpen: record.isOpen, isExpanded: false }));
        }
      }
    }
    sharedReady = true;
  })().catch(() => { sharedReady = true; });
  return bootstrapPromise;
}

function readJson(key) {
  try { return JSON.parse(sessionStorage.getItem(key) || "null"); }
  catch { return null; }
}

export function readWidgetView() {
  return readJson(VIEW_KEY) || {};
}

export function saveWidgetView({ explicit = false } = {}) {
  if (explicit) viewChangedExplicitly = true;
  // Background startup work can run before shared restoration finishes. Only
  // an actual open/close/expand action may replace the saved view at that point.
  if (!sharedReady && !explicit) return;
  try {
    sessionStorage.setItem(VIEW_KEY, JSON.stringify({
      isOpen: state.isOpen, isExpanded: state.isExpanded,
    }));
  } catch { /* Storage can be disabled. */ }
  if (explicit && !state.currentConversation?.conversationId && !state.liveConversation?.conversationId) {
    publishSharedView(state.isOpen);
  }
}

export function saveDirectLineTransport() {
  const dl = state.directLine;
  if (!dl?.conversationId || !dl.token) return;
  try {
    sessionStorage.setItem(TRANSPORT_KEY, JSON.stringify({
      conversationId: dl.conversationId, token: dl.token,
      watermark: dl.watermark,
      threadId: state.botConversation?.conversationId || dl.conversationId,
    }));
    const threadId = state.botConversation?.conversationId || dl.conversationId;
    sessionStorage.setItem(`${TRANSPORT_KEY}:${threadId}`, sessionStorage.getItem(TRANSPORT_KEY));
  } catch { /* Keep the running connection usable without persistence. */ }
}

export function getDirectLineTransport(conversationId = state.botConversation?.conversationId || state.currentConversation?.conversationId) {
  if (typeof conversationId !== "string" || !conversationId.trim()) return null;
  const transport = readJson(`${TRANSPORT_KEY}:${conversationId}`) || readJson(TRANSPORT_KEY);
  return transport && (transport.threadId || transport.conversationId) === conversationId &&
    typeof transport.conversationId === "string" && transport.conversationId.length > 0 &&
    typeof transport.token === "string" && transport.token.length > 0 ? {
      ...transport,
      ...(restoredConversationId === conversationId ? { watermark: restoredWatermark } : {}),
    } : null;
}

export function requiresConversationReconnect() {
  return !!restoredConversationId && restoredConversationId === (state.botConversation?.conversationId || state.currentConversation?.conversationId);
}

export async function reconnectDirectLine(transport) {
  const conversationId = transport.threadId || transport.conversationId;
  const conv = [state.botConversation, state.currentConversation].find((value) => value?.conversationId === conversationId);
  let token = await ensureCustomerSession(conversationId, { allowCreate: false });
  const reconnect = () => liveApiFetch(`/api/chat/conversations/${encodeURIComponent(conversationId)}/reconnect`, {
    method: "POST", token, cache: "no-store", signal: AbortSignal.timeout(15000),
    body: {
      email: conv?.email || state.currentUserEmail || "",
      ...(conv?.spId ? { itemId: conv.spId } : {}),
      ...(transport.watermark != null ? { watermark: String(transport.watermark) } : {}),
    },
  });
  let conversation;
  try { conversation = await reconnect(); }
  catch (error) {
    // Without an email the bot saves the chat, a moment after the question. Until then
    // (or if the question never reached the bot) continue with this tab's own connection.
    if (error.status === 404 && error.message === "Saved conversation item not found" &&
        transport.token && conv && !conv.spId && !conv.email) {
      return { ...transport, threadId: conversationId };
    }
    if (error.status !== 401 && (error.status !== 403 || error.message !== "Conversation is bound to a different session")) throw error;
    token = await recoverRejectedCustomerSession(conversationId, token);
    try { conversation = await reconnect(); }
    catch (recoveryError) {
      if (recoveryError.status === 403) recoveryError.code = "CUSTOMER_SESSION_RECOVERY_REQUIRED";
      throw recoveryError;
    }
  }
  if (conversation.conversationId !== conversationId || !conversation.streamUrl || typeof conversation.streamUrl !== "string" ||
      !conversation.token || typeof conversation.token !== "string" || !conversation.itemId ||
      (conv?.spId && String(conv.spId) !== String(conversation.itemId))) {
    throw new Error("Invalid conversation reconnect response");
  }
  if (conv) {
    conv.spId = conv.spId || conversation.itemId;
    conv.requiresExistingItem = true;
  }
  confirmCustomerSession(conversationId, token);
  return { ...transport, ...conversation, threadId: conversationId };
}

export function clearConversationCheckpoint() {
  ++writeVersion;
  savedPlaintext = "";
  restoredConversationId = "";
  restoredWatermark = undefined;
  try {
    if (!hasActiveLiveChat()) sessionStorage.removeItem(CHECKPOINT_KEY);
    sessionStorage.removeItem(TRANSPORT_KEY);
  } catch { /* Storage can be disabled. */ }
}

export function checkpointConversation() {
  saveWidgetView();
  saveDirectLineTransport();
  saveRecentConversations();
  const conv = state.currentConversation;
  const live = state.liveSession?.conversation || state.liveConversation;
  const threadId = conv?.conversationId || live?.conversationId;
  if (!conv?.conversationId && !live?.conversationId) return pendingWrite;
  // Snapshot now, before awaiting any API; later responses cannot overwrite it.
  const plaintext = JSON.stringify({
    conversation: conv, userId: state.userId, email: state.currentUserEmail,
    liveConversation: hasActiveLiveChat() ? live : null,
    liveUnreadCount: state.liveUnreadCount || 0,
    botConversation: state.botConversation,
    credentials: sharedCredentials(),
    isOpen: state.isOpen,
    liveAgentEmailGate: state.liveAgentEmailGate,
    acceptedNewCustomerConversationId: state.acceptedNewCustomerConversationId,
    acceptedNewCustomerEmail: state.acceptedNewCustomerEmail,
    pendingHandoffSummary: state.pendingHandoffSummary,
    watermark: state.directLine?.watermark,
  }, (key, value) => key === "conversationIdPending" ? undefined : value);
  if (plaintext === savedPlaintext) return pendingWrite.then(() => { publishCurrentCheckpoint(); });
  const version = ++writeVersion;
  pendingWrite = encryptStorageValue(plaintext).then((encrypted) => {
    if (version !== writeVersion) return;
    sessionStorage.setItem(CHECKPOINT_KEY, encrypted);
    savedThreadId = threadId;
    savedPlaintext = plaintext;
    publishCurrentCheckpoint();
  }).catch(() => {
    // Preserve the last good checkpoint if the API or storage is unavailable.
  });
  return pendingWrite;
}

export function restoreConversationCheckpoint() {
  if (restorePromise) return restorePromise;
  restorePromise = (async () => {
    const version = writeVersion;
    const encrypted = sessionStorage.getItem(CHECKPOINT_KEY);
    if (!encrypted || state.currentConversation) return;
    const saved = JSON.parse(await decryptStorageValue(encrypted));
    const conv = saved?.conversation;
    const live = saved?.liveConversation;
    const validConversation = (value) => value && typeof value.conversationId === "string" && Array.isArray(value.messages);
    if (!validConversation(conv) && !validConversation(live)) return;
    // Host-supplied identity takes precedence over a previous user's checkpoint.
    if (state.currentUserEmail && saved.email && state.currentUserEmail !== saved.email) return;
    if (state.currentConversation || version !== writeVersion) return;
    state.currentConversation = validConversation(conv) ? conv : null;
    savedThreadId = state.currentConversation?.conversationId || live?.conversationId || "";
    state.liveConversation = validConversation(live) ?
      (live.conversationId === conv?.conversationId ? conv : live) :
      (["pending", "assigned"].includes(conv?.liveAgent?.status) ? conv : null);
    state.liveUnreadCount = Math.max(0, Number(saved.liveUnreadCount) || 0);
    const bot = saved.botConversation;
    state.botConversation = validConversation(bot) ?
      (bot.conversationId === conv?.conversationId ? conv : bot) :
      (state.liveConversation === conv ? null : conv);
    restoredConversationId = state.botConversation?.conversationId || conv?.conversationId || "";
    restoredWatermark = saved.watermark;
    state.currentUserEmail = saved.email || state.currentUserEmail;
    state.userId = saved.userId || state.userId;
    state.conversations = [conv, state.liveConversation, state.botConversation]
      .filter((value, index, all) => value && all.findIndex((item) => item?.conversationId === value.conversationId) === index);
    state.liveAgentEmailGate = saved.liveAgentEmailGate || null;
    state.acceptedNewCustomerConversationId = saved.acceptedNewCustomerConversationId || "";
    state.acceptedNewCustomerEmail = saved.acceptedNewCustomerEmail || "";
    state.pendingHandoffSummary = saved.pendingHandoffSummary || "";
  })().catch(() => {
    // Do not discard a saved conversation on a transient restoration failure.
    restorePromise = null;
  });
  return restorePromise;
}

export function hasActiveLiveChat() {
  const status = (state.liveConversation || state.currentConversation)?.liveAgent?.status;
  return !!state.liveSession || status === "pending" || status === "assigned";
}

export function isViewingLiveChat() {
  const live = state.liveSession?.conversation || state.liveConversation;
  return hasActiveLiveChat() && !!live && state.currentConversation?.conversationId === live.conversationId;
}
