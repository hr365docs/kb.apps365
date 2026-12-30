// Conversation model: serialize/parse, local-storage cache, history load and save through the Node API.
import { conversationSourceDetails, readConversationSource } from "./conversation-persistence.mjs";
import { API_BASE_URL, LOCAL_CONVERSATION_STORAGE_PREFIX, canUseRemotePersistence, tenantId } from "./config.js";
import { state } from "./state.js";
import { searchInput } from "./dom.js";
import { hasStoredUserEmail, initializeUserIdentity, normalizeEmail, userName } from "./identity.js";
import { ensureCustomerSession, getHistoryAccessToken } from "./customer-session.js";
import { renderHistoryList } from "./shell.js";
import { ensureWebChatInitialized, waitForDirectLineConversationId } from "./directline.js";
import { decryptStorageValue, encryptStorageValue } from "./storage-api.js";
import { checkpointConversation } from "./session-continuity.js";
import { uploadPendingBotAttachments } from "./bot-attachments.js";
import { restoreRecentConversations } from "./recent-conversations.js";
import { plainUrl } from "./page-history.js";

let conversationLoadStarted = false;
let conversationLoadVersion = 0;
let serverHistoryReloadScheduled = false;
let conversationSaveTimer = null;

export function getConversationKey(conv) {
  return conv?.conversationId || conv?.spId || conv?.id || "";
}

function normalizeConversationTimestamp(value) {
  if (!value) return Date.now();
  const ts = new Date(value).getTime();
  return Number.isNaN(ts) ? Date.now() : ts;
}

function getLocalConversationScope() {
  const scope = [
    tenantId,
    window.location.pathname || "/",
    state.currentUserEmail || "anonymous",
  ].join(":");
  return scope;
}

const localStorageKeys = new Map();
async function getLocalConversationStorageKey(scope) {
  if (!localStorageKeys.has(scope)) {
    localStorageKeys.set(scope, encryptStorageValue(scope).then(
      (encrypted) => `${LOCAL_CONVERSATION_STORAGE_PREFIX}:encrypted:${encrypted}`,
    ).catch((error) => {
      localStorageKeys.delete(scope);
      throw error;
    }));
  }
  return localStorageKeys.get(scope);
}

// Live-chat images keep their stored id (an upload still in progress has none yet).
// Stored server messages name it "id"; widget transcripts name it "liveAttachmentId".
const LIVE_ATTACHMENT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function savedLiveAttachmentId(att) {
  const id = String(att?.liveAttachmentId || "");
  if (id && !id.startsWith("pending-")) return id;
  // Only the API's own UUID ids count, never ids of other (bot) attachments.
  const serverId = String(att?.id || "");
  return LIVE_ATTACHMENT_UUID.test(serverId) && !att?.contentUrl ? serverId : "";
}

// blob: URLs only work in the page that created them, so they are never stored.
function storableUrl(url) {
  return String(url || "").startsWith("blob:") ? "" : url || "";
}

export function cloneConversationForStorage(
  conv,
  { includeContentUrl = false } = {},
) {
  if (!conv) return null;

  return {
    ...conv,
    messages: (conv.messages || []).map((message) => ({
      ...message,
      from: message.from ? { ...message.from } : message.from,
      attachments: Array.isArray(message.attachments)
        ? message.attachments.map((att) => ({
            name: att.name || "Attachment",
            contentType: att.contentType || "",
            ...(savedLiveAttachmentId(att) ? { liveAttachmentId: savedLiveAttachmentId(att) } : {}),
            ...(includeContentUrl
              ? {
                  contentUrl: storableUrl(att.contentUrl),
                  thumbnailUrl: storableUrl(att.thumbnailUrl),
                }
              : {}),
          }))
        : [],
    })),
  };
}

function normalizeLocalConversationItem(item) {
  if (!item) return null;

  const messages = sanitizeStoredMessages(item.messages || []);
  const previewSource = messages[messages.length - 1] || {
    text: item.preview || item.title || "",
  };
  const preview = getActivityPreview(previewSource);
  const title =
    item.title ||
    messages.find((m) => m.from?.role === "user")?.text?.trim() ||
    preview ||
    "New chat";

  return {
    spId: item.spId || null,
    requiresExistingItem: item.requiresExistingItem === true || Boolean(item.spId),
    conversationId: item.conversationId || item.id || `local-${Date.now()}`,
    title: title.slice(0, 50),
    preview,
    timestamp: normalizeConversationTimestamp(
      item.timestamp || item.modified || item.createdAt,
    ),
    createdAt: item.createdAt || new Date().toISOString(),
    email: item.email || state.currentUserEmail || "",
    pageUrl: item.pageUrl || plainUrl(),
    userIp: item.userIp || "",
    userBrowser: item.userBrowser || "",
    userOS: item.userOS || "",
    userLocation: item.userLocation || "",
    userId: item.userId || state.userId || "",
    userGuid: item.userGuid || "",
    source: readConversationSource(item),
    feedback: item.feedback || {},
    rating: item.rating || null,
    ratingCardShown: Boolean(item.ratingCardShown || item.rating),
    liveAgent: normalizeLiveAgent(item.liveAgent),
    messages,
  };
}

async function loadConversationsFromLocalStorage() {
  try {
    const scope = getLocalConversationScope();
    const key = await getLocalConversationStorageKey(scope);
    const legacyKey = `${LOCAL_CONVERSATION_STORAGE_PREFIX}:${scope}`;
    const raw = localStorage.getItem(key) || localStorage.getItem(legacyKey);
    if (!raw) return [];
    const parsed = JSON.parse(await decryptStorageValue(raw));
    if (!Array.isArray(parsed)) return [];
    // Migrate the old email-containing key only after successful restoration.
    if (!localStorage.getItem(key)) localStorage.setItem(key, raw);
    localStorage.removeItem(legacyKey);
    return parsed.map(normalizeLocalConversationItem).filter(Boolean);
  } catch {
    return [];
  }
}

async function saveConversationsToLocalStorage(ratingOverride) {
  try {
    const scope = getLocalConversationScope();
    const snapshot = state.conversations
      .filter(isConversationForCurrentUser)
      .map((conv) =>
        cloneConversationForStorage(
          ratingOverride && getConversationKey(conv) === getConversationKey(ratingOverride) ? ratingOverride : conv,
          { includeContentUrl: true },
        ),
      );
    const key = await getLocalConversationStorageKey(scope);
    const encrypted = await encryptStorageValue(JSON.stringify(snapshot));
    localStorage.setItem(key, encrypted);
    localStorage.removeItem(`${LOCAL_CONVERSATION_STORAGE_PREFIX}:${scope}`);
  } catch (error) {
    if (ratingOverride) throw error;
    console.warn("Unable to save conversations locally", error);
  }
}

// Older versions could save the user's own message as a bot message. Bot message ids look
// like "<chat id>|0000001"; only messages sent from this widget have a plain UUID.
const WIDGET_MESSAGE_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
function restoreUserMessages(messages) {
  const isBot = (message) => message.from?.role === "bot";
  if (!messages.some((message) => isBot(message) && String(message.id).includes("|"))) return messages;
  return messages.map((message) => isBot(message) && WIDGET_MESSAGE_ID.test(message.id)
    ? { ...message, from: { id: state.userId, name: userName, role: "user" } }
    : message);
}

function sanitizeStoredMessages(rawMessages) {
  if (!Array.isArray(rawMessages)) return [];

  return restoreUserMessages(rawMessages
    .map((message, index) => {
      if (!message) return null;
      if (message.type && message.from) return message;

      const role =
        message.role === "assistant"
          ? "bot"
          : message.role === "bot"
            ? "bot"
            : message.role === "agent"
              ? "agent"
              : "user";
      const text = message.content || message.text || "";
      const attachments = Array.isArray(message.attachments)
        ? message.attachments.map((att) => ({
            name: att.name || "Attachment",
            contentType: att.contentType || "",
            contentUrl: att.contentUrl || "",
            thumbnailUrl: att.thumbnailUrl || "",
            ...(savedLiveAttachmentId(att) ? { liveAttachmentId: savedLiveAttachmentId(att) } : {}),
          }))
        : [];

      const isAgent = role === "agent";
      return {
        id: message.id || `msg-${index}`,
        type: "message",
        text,
        ...(message.stopped === true ? { stopped: true } : {}),
        attachments,
        from: {
          id:
            role === "user"
              ? state.userId
              : isAgent
                ? message.senderEmail || "agent"
                : "bot",
          name:
            role === "user"
              ? userName
              : isAgent
                ? message.senderName || "Support agent"
                : "Copilot",
          role,
          ...(isAgent && message.senderEmail
            ? { email: message.senderEmail }
            : {}),
        },
        timestamp: message.timestamp || new Date().toISOString(),
      };
    })
    .filter(Boolean));
}

const LIVE_AGENT_STATUSES = [
  "none",
  "pending",
  "assigned",
  "fallback",
  "closed",
];

export function normalizeLiveAgent(value) {
  const status = LIVE_AGENT_STATUSES.includes(value?.status)
    ? value.status
    : "none";
  return {
    status,
    ...(value?.assignedAgentEmail
      ? { assignedAgentEmail: value.assignedAgentEmail }
      : {}),
    ...(value?.assignedAgentName
      ? { assignedAgentName: value.assignedAgentName }
      : {}),
    // How often an agent has left this chat (set by the API). Saves and other tabs
    // with a lower number still describe the previous agent.
    ...(Number(value?.handovers) > 0 ? { handovers: Number(value.handovers) } : {}),
  };
}

function serializeMessageRole(message) {
  const role = message.from?.role;
  if (role === "bot") return "assistant";
  if (role === "agent") return "agent";
  return "user";
}

// Builds the whole ConversationDetails object: everything that used to live in
// separate list columns, plus the message transcript.
function serializeConversation(conv, { includeContentUrl = false } = {}) {
  return {
    title: conv.title || conv.preview || "New chat",
    pageUrl: conv.pageUrl || plainUrl(),
    userIp: conv.userIp || state.userPublicIp || "",
    userBrowser: conv.userBrowser || "",
    userOS: conv.userOS || "",
    userLocation: conv.userLocation || "",
    feedback: conv.feedback || {},
    messages: (conv.messages || []).map((message) => {
      const role = serializeMessageRole(message);
      return {
        id: message.id || "",
        role,
        content: message.text || "",
        // "You stopped this response." note: shown as a note, not as an answer, when reloaded.
        ...(message.stopped === true ? { stopped: true } : {}),
        ...(role === "agent" && message.from?.email
          ? { senderEmail: message.from.email }
          : {}),
        ...(role === "agent" && message.from?.name
          ? { senderName: message.from.name }
          : {}),
        attachments: Array.isArray(message.attachments)
          ? message.attachments.map((att) => ({
              name: att.name || "Attachment",
              contentType: att.contentType || "",
              ...(savedLiveAttachmentId(att) ? { liveAttachmentId: savedLiveAttachmentId(att) } : {}),
              ...(includeContentUrl
                ? {
                    contentUrl: storableUrl(att.contentUrl),
                    thumbnailUrl: storableUrl(att.thumbnailUrl),
                  }
                : {}),
            }))
          : [],
        timestamp: message.timestamp || new Date().toISOString(),
      };
    }),
    ratingPrompted: Boolean(conv.ratingCardShown || conv.rating),
    rating: conv.rating || null,
    liveAgent: normalizeLiveAgent(conv.liveAgent),
    ...conversationSourceDetails(conv.source),
  };
}

// A live-chat message can be stored twice: the API's copy (server id) and this
// widget's copy (customer "cm-…", agent "agent-<server id>"). Show only the widget's
// copy when both exist (same rules as the API's merge, incl. older items).
function dropServerCopies(rawMessages) {
  if (!Array.isArray(rawMessages)) return [];
  const ids = new Set(rawMessages.map((m) => m?.id).filter(Boolean));
  const attachmentIds = new Set();
  const widgetCustomerTexts = [];
  for (const m of rawMessages) {
    const id = String(m?.id || "");
    if (!id.startsWith("cm-") && !id.startsWith("agent-")) continue;
    for (const a of Array.isArray(m.attachments) ? m.attachments : []) {
      if (a?.liveAttachmentId) attachmentIds.add(a.liveAttachmentId);
    }
    const text = String(m.content ?? m.text ?? "").trim();
    if (id.startsWith("cm-") && text) {
      widgetCustomerTexts.push({ text, at: Date.parse(m.timestamp) || 0 });
    }
  }
  return rawMessages.filter((m) => {
    const id = String(m?.id || "");
    if (!LIVE_ATTACHMENT_UUID.test(id)) return true; // not an API copy
    if (ids.has(`agent-${id}`)) return false;
    if (m.clientMessageId && ids.has(m.clientMessageId)) return false;
    const atts = Array.isArray(m.attachments) ? m.attachments : [];
    if (atts.length && atts.every((a) => a?.id && attachmentIds.has(a.id))) return false;
    // API copies always carry senderName; the widget's own (bot-chat) messages don't.
    if (m.role === "user" && Object.prototype.hasOwnProperty.call(m, "senderName")) {
      const text = String(m.content ?? "").trim();
      const at = Date.parse(m.timestamp) || 0;
      if (text && widgetCustomerTexts.some((w) => w.text === text && Math.abs(w.at - at) <= 120000)) return false;
    }
    return true;
  });
}

function parseConversationItem(item) {
  const rawDetails = item.ConversationDetails || "";
  let parsed = {};
  if (rawDetails) {
    try {
      parsed = JSON.parse(rawDetails) || {};
    } catch {
      parsed = {};
    }
  }

  const messages = sanitizeStoredMessages(dropServerCopies(parsed.messages || []));
  const previewSource = messages[messages.length - 1] || {
    text: parsed.title || "",
  };
  const preview = getActivityPreview(previewSource);
  const title =
    parsed.title ||
    messages.find((m) => m.from?.role === "user")?.text?.trim() ||
    preview ||
    "New chat";
  const feedback =
    parsed.feedback && typeof parsed.feedback === "object"
      ? parsed.feedback
      : {};
  const liveAgent = normalizeLiveAgent(
    parsed.liveAgent || { status: item.LiveAgentEscalated },
  );

  return {
    spId: item.Id || item.ID || null,
    requiresExistingItem: true,
    conversationId:
      item.ConversationId ||
      item.ConversationID ||
      `sp-${item.Id || item.ID || Date.now()}`,
    title: title.slice(0, 50),
    preview,
    timestamp: normalizeConversationTimestamp(item.Modified || item.Created),
    createdAt: item.Created || new Date().toISOString(),
    email: item.UserEmail || "",
    pageUrl: parsed.pageUrl || "",
    userIp: parsed.userIp || "",
    userBrowser: item.UserBrowser || parsed.userBrowser || "",
    userOS: item.UserOS || parsed.userOS || "",
    userLocation: item.UserLocation || parsed.userLocation || "",
    userId: item.UserEmail || "",
    userGuid: item.UserGUID || "",
    source: readConversationSource(parsed),
    rating: item.Rating
      ? { value: Number(item.Rating), comment: item.FeedbackComment || "" }
      : null,
    ratingCardShown: parsed.ratingPrompted === true || Boolean(item.Rating),
    feedback,
    liveAgent,
    messages,
  };
}
function buildConversationFields(conv) {
  const details = serializeConversation(conv, { includeContentUrl: true });
  return {
    Title: String(details.title || "New chat").slice(0, 255),
    ConversationId: conv.conversationId || "",
    UserEmail: conv.email || state.currentUserEmail || "",
    PageUrl: String(details.pageUrl || ""), // Several lines after a live agent was asked for.
    UserIP: String(details.userIp || ""),
    UserBrowser: String(details.userBrowser || "").slice(0, 255),
    UserOS: String(details.userOS || "").slice(0, 255),
    UserLocation: String(details.userLocation || ""),
    ConversationDetails: JSON.stringify(details),
    LiveAgentEscalated: details.liveAgent.status,
    Rating: conv.rating?.value ?? null,
    FeedbackComment: conv.rating?.comment || "",
  };
}

// Later statuses written by the API (agent joined, chat closed) must not be rolled
// back by a widget save built from an older in-memory copy.
const LIVE_AGENT_STATUS_RANK = {
  none: 0,
  pending: 1,
  fallback: 1,
  assigned: 2,
  closed: 3,
};

// widgetDetails: serializeConversation() output. rawCurrent: the item's stored JSON.
// Keeps keys the widget doesn't model (session, fallback, ...), liveAgent extras
// (assignedAgentId), and agent messages the widget hasn't received yet.
function mergeServerOwnedDetails(widgetDetails, rawCurrent) {
  let current = null;
  try {
    current = JSON.parse(rawCurrent || "null");
  } catch {
    current = null;
  }
  if (!current || typeof current !== "object" || Array.isArray(current))
    return widgetDetails;

  const serverLive =
    current.liveAgent && typeof current.liveAgent === "object"
      ? current.liveAgent
      : {};
  const widgetStatus = widgetDetails.liveAgent.status;
  const serverStatus = LIVE_AGENT_STATUSES.includes(serverLive.status)
    ? serverLive.status
    : "none";
  const liveAgent = {
    ...serverLive,
    ...widgetDetails.liveAgent,
    status:
      LIVE_AGENT_STATUS_RANK[serverStatus] >
      LIVE_AGENT_STATUS_RANK[widgetStatus]
        ? serverStatus
        : widgetStatus,
  };

  const knownIds = new Set(widgetDetails.messages.map((m) => m.id));
  const missingAgentMessages = (
    Array.isArray(current.messages) ? current.messages : []
  ).filter(
    (m) =>
      m?.role === "agent" &&
      m.id &&
      !knownIds.has(m.id) &&
      !knownIds.has(`agent-${m.id}`),
  );
  const time = (m) => Date.parse(m.timestamp) || 0;
  const messages = missingAgentMessages.length
    ? [...widgetDetails.messages, ...missingAgentMessages].sort(
        (a, b) => time(a) - time(b),
      )
    : widgetDetails.messages;

  return { ...current, ...widgetDetails, liveAgent, messages };
}

function isConversationForCurrentUser(conv) {
  const ownerEmail = String(conv.email || "")
    .trim()
    .toLowerCase();
  const currentEmail = String(state.currentUserEmail || "")
    .trim()
    .toLowerCase();

  if (!currentEmail || !ownerEmail) return false;
  return ownerEmail === currentEmail;
}

async function persistConversation(conv) {
  if (!conv) return;
  // Don't write the item until its ConversationId (directLine.conversationId) is known,
  // so the save carries the real id instead of an empty one.
  if (conv.conversationIdPending) await conv.conversationIdPending;
  if (!canUseRemotePersistence) {
    await saveConversationsToLocalStorage();
    return conv;
  }
  if (!conv.conversationId) return conv;

  // Each tab has its own save queue. Serialize the complete API write across
  // same-origin tabs too, so first saves cannot race to create the same item.
  const save = () => persistRemoteConversation(conv);
  if (globalThis.navigator?.locks?.request) {
    return navigator.locks.request(
      `cw-conversation-save:${API_BASE_URL}:${tenantId}:${conv.conversationId}`,
      save,
    );
  }
  return save();
}

async function persistRemoteConversation(conv) {
  // The API owns the SharePoint write: it finds/creates the item and merges the
  // server-owned parts of ConversationDetails (session binding, assignedAgentId,
  // agent messages, later liveAgent status) before saving.
  const liveToken = state.liveSession?.conversationId === conv.conversationId && state.liveSession.token;
  const token = liveToken || await ensureCustomerSession(conv.conversationId);
  const response = await fetch(`${API_BASE_URL}/api/chat/conversations`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      email: normalizeEmail(conv.email || state.currentUserEmail),
      fields: buildConversationFields(conv),
      updateOnly: conv.requiresExistingItem === true || Boolean(conv.spId),
      ...(conv.spId ? { itemId: conv.spId } : {}),
    }),
  });
  if (!response.ok) {
    throw new Error(`Conversation save failed (${response.status})`);
  }
  const data = await response.json().catch(() => null);
  const savedId = data?.id ?? data?.Id ?? data?.ID ?? data?.spId ?? null;
  if ((conv.requiresExistingItem || conv.spId) &&
      (!savedId || data?.conversationId !== conv.conversationId ||
        (conv.spId && String(savedId) !== String(conv.spId)))) {
    throw new Error("Saved conversation item did not match the selected chat");
  }
  if (savedId && !conv.spId) conv.spId = savedId;
  if (savedId) {
    conv.requiresExistingItem = true;
    void checkpointConversation();
    // The item exists now, so files sent with its messages can be attached to it.
    void uploadPendingBotAttachments(conv, token, saveConversationNow);
  }
  return conv;
}

// Which Direct Line conversation a history request can authenticate as: the active
// session's conversation, else the open conversation, else the live Direct Line one.
export function getHistoryConversationId() {
  return (
    (state.customerSessionToken && state.customerSessionConversationId) ||
    state.currentConversation?.conversationId ||
    state.directLine?.conversationId ||
    ""
  );
}

// History was requested before any conversation id existed. Once Direct Line is online
// (one attempt per page), reload so the server history replaces the local fallback.
function scheduleServerHistoryReload() {
  if (serverHistoryReloadScheduled) return;
  serverHistoryReloadScheduled = true;
  const loadVersion = conversationLoadVersion;
  void ensureWebChatInitialized()
    .then(() => waitForDirectLineConversationId())
    .then((conversationId) => {
      if (!conversationId) throw new Error("History session is unavailable");
      return state.conversationSaveQueue
        .then(() => loadConversations(true))
        .then(() => renderHistoryList(searchInput?.value || ""));
    })
    .catch(() => {
      if (loadVersion !== conversationLoadVersion) return;
      state.conversationHistoryStatus = "error";
      renderHistoryList(searchInput?.value || "");
    })
    .finally(() => { serverHistoryReloadScheduled = false; });
}

// Awaitable save for explicit user actions that must report API failures.
// Keep the shared queue usable even when this particular request fails.
export function saveConversationNow(conv) {
  const save = state.conversationSaveQueue.then(() => persistConversation(conv));
  state.conversationSaveQueue = save.catch(() => {});
  return save;
}

// Explicit feedback updates an existing item only; it never uses the upsert
// endpoint or the bot's unacknowledged event path.
export function saveConversationRating(conv, rating) {
  const save = state.conversationSaveQueue.then(async () => {
    if (conv.conversationIdPending) await conv.conversationIdPending;
    if (!conv.conversationId) throw new Error("Rating conversation is not available");
    if (!canUseRemotePersistence) {
      await saveConversationsToLocalStorage({ ...conv, rating });
      return { spId: conv.spId, rating };
    }
    const write = async () => {
      const token = state.liveSession?.conversationId === conv.conversationId
        ? state.liveSession.token : await ensureCustomerSession(conv.conversationId);
      const response = await fetch(`${API_BASE_URL}/api/chat/conversations/${encodeURIComponent(conv.conversationId)}/rating`, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ rating: rating.value, comment: rating.comment || "", email: normalizeEmail(conv.email || state.currentUserEmail), ...(conv.spId ? { itemId: conv.spId } : {}) }),
        signal: AbortSignal.timeout(15000),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || data?.conversationId !== conv.conversationId ||
          data?.rating?.value !== rating.value || data.rating.comment !== (rating.comment || "") ||
          !data.id || (conv.spId && String(data.id) !== String(conv.spId))) {
        throw new Error(`Rating save was not confirmed (${response.status})`);
      }
      return { spId: data.id, rating: data.rating };
    };
    return globalThis.navigator?.locks?.request
      ? navigator.locks.request(`cw-conversation-save:${API_BASE_URL}:${tenantId}:${conv.conversationId}`, write)
      : write();
  });
  state.conversationSaveQueue = save.catch(() => {});
  return save;
}

export function queueConversationSave(conv, immediate = false) {
  if (!conv) return;
  void checkpointConversation();
  clearTimeout(conversationSaveTimer);

  if (!canUseRemotePersistence) {
    conversationSaveTimer = setTimeout(
      () => {
        state.conversationSaveQueue = state.conversationSaveQueue
          .then(() => saveConversationsToLocalStorage());
      },
      immediate ? 0 : 150,
    );
    return;
  }

  if (immediate) {
    state.conversationSaveQueue = state.conversationSaveQueue
      .then(() => persistConversation(conv))
      .catch((error) => {
        console.error("Unable to save conversation", error);
      });
    return;
  }

  conversationSaveTimer = setTimeout(() => {
    state.conversationSaveQueue = state.conversationSaveQueue
      .then(() => persistConversation(conv))
      .catch((error) => {
        console.error("Unable to save conversation", error);
      });
  }, 500);
}

export async function loadConversations(forceReload = false) {
  if (forceReload) {
    state.conversationLoadPromise = null;
  } else if (state.conversationLoadPromise) {
    return state.conversationLoadPromise;
  }

  if (forceReload) {
    conversationLoadStarted = false;
  }

  const loadVersion = ++conversationLoadVersion;
  state.conversationHistoryStatus = "loading";
  renderHistoryList(searchInput?.value || "");

  state.conversationLoadPromise = (async () => {
    try {
      await initializeUserIdentity();
      if (!state.currentUserEmail) {
        // No email: the API has no list, so use the chats this browser knows.
        const restored = await restoreRecentConversations();
        if (loadVersion === conversationLoadVersion) {
          // An unreadable saved email is an error, not an empty history.
          state.conversationHistoryStatus = restored && !hasStoredUserEmail() ? "loaded" : "error";
          conversationLoadStarted = true;
          renderHistoryList(searchInput?.value || "");
        }
        return state.conversations;
      }

      let serverItems = null;
      if (canUseRemotePersistence) {
        const historyToken = await getHistoryAccessToken();
        if (historyToken) {
          const response = await fetch(
            `${API_BASE_URL}/api/chat/conversations?email=${encodeURIComponent(state.currentUserEmail)}`,
            {
              method: "GET",
              headers: {
                Accept: "application/json",
                "Content-Type": "application/json",
                Authorization: `Bearer ${historyToken}`,
              },
              signal: AbortSignal.timeout(30000),
            },
          );
          if (!response.ok) {
            throw new Error(
              `Conversation list request failed (${response.status})`,
            );
          }
          const data = await response.json();
          serverItems = Array.isArray(data)
            ? data
            : Array.isArray(data?.conversations)
              ? data.conversations
              : Array.isArray(data?.items)
                ? data.items
                : Array.isArray(data?.value)
                  ? data.value
                  : null;
          if (!serverItems) throw new Error("Invalid conversation list response");
        } else {
          // No conversation session yet: use the local cache now and load server
          // history as soon as the Direct Line conversation id (and so a session) exists.
          scheduleServerHistoryReload();
        }
      }
      const conversations = serverItems
        ? serverItems
            .map(parseConversationItem)
            .filter(isConversationForCurrentUser)
        : await loadConversationsFromLocalStorage();
      if (loadVersion !== conversationLoadVersion) {
        return state.conversations;
      }
      state.conversations = conversations;
      if (state.currentConversation) {
        const key = getConversationKey(state.currentConversation);
        const stillPresent = state.conversations.some(
          (c) => getConversationKey(c) === key,
        );
        if (!stillPresent) {
          state.conversations.unshift(state.currentConversation);
        }
      }

      conversationLoadStarted = true;
      state.conversationHistoryStatus = canUseRemotePersistence && serverItems === null
        ? "loading" : "loaded";
      renderHistoryList(searchInput?.value || "");
      return state.conversations;
    } catch (error) {
      if (canUseRemotePersistence) {
        console.warn(
          "Unable to load conversations from the chat API, using local cache",
          error,
        );
      }
      const cached = await loadConversationsFromLocalStorage();
      if (loadVersion !== conversationLoadVersion) {
        return state.conversations;
      }
      // A failed request must not erase a restored/current conversation or an
      // already displayed list. Keep any cache entries that are not present yet.
      state.conversations = state.conversations.filter(isConversationForCurrentUser);
      const known = new Set(state.conversations.map(getConversationKey));
      for (const conv of cached) {
        if (!known.has(getConversationKey(conv))) {
          state.conversations.push(conv);
          known.add(getConversationKey(conv));
        }
      }
      if (state.currentConversation && !known.has(getConversationKey(state.currentConversation))) {
        state.conversations.unshift(state.currentConversation);
      }
      state.conversationHistoryStatus = "error";
      conversationLoadStarted = true;
      renderHistoryList(searchInput?.value || "");
      return state.conversations;
    } finally {
      if (loadVersion === conversationLoadVersion) {
        state.conversationLoadPromise = null;
      }
    }
  })();

  return state.conversationLoadPromise;
}

export function getActivityPreview(activity) {
  if (activity.text && activity.text.trim()) return activity.text;
  if (activity.attachments?.length) {
    const names = activity.attachments
      .map((a) => a.name || "file")
      .join(", ");
    return `📎 ${names}`;
  }
  return "Message";
}
