// Customer session JWT for the live-chat API (/api/chat/session, /bind) and the shared liveApiFetch helper.
import { API_BASE_URL, LIVE_SESSION_STORAGE_PREFIX } from "./config.js";
import { state } from "./state.js";
import { userName } from "./identity.js";
import { onCustomerSessionReady } from "./branding-ui.js";
import { checkpointConversation } from "./session-continuity.js";
import { decryptStorageValue, encryptStorageValue } from "./storage-api.js";
import { readSavedSharedCheckpoint } from "./cross-tab.js";

let customerSessionPromise = null;
const sharedSessionWaiters = new Map();
const resumeRestores = new Map();
const resumeWrites = new Map();
const rejectedBindings = new Map();
const RESUME_PREFIX = "cw-customer-resume-v1:";
let historyAccessToken = "";
let historyAccessPromise;
const automaticResumes = new Map();

// History uses its own API context. It must not replace or bind the selected chat.
export async function getHistoryAccessToken() {
  if (decodeJwtExpiry(historyAccessToken) > Date.now() + 60_000) return historyAccessToken;
  if (!historyAccessPromise) {
    historyAccessPromise = liveApiFetch("/api/chat/session", {
      method: "POST", token: null, body: { conversationId: `history-${crypto.randomUUID()}` },
      signal: AbortSignal.timeout(10000), cache: "no-store",
    }).then(data => {
      if (!data?.token) throw new Error("History session unavailable");
      historyAccessToken = data.token;
      return data.token;
    }).finally(() => { historyAccessPromise = null; });
  }
  return historyAccessPromise;
}

// Restore through the same server-authorized history scope, with no user prompt.
async function resumeSavedConversation(conversationId) {
  if (automaticResumes.has(conversationId)) return automaticResumes.get(conversationId);
  const promise = (async () => {
    const conv = [state.currentConversation, state.botConversation, state.liveConversation, ...state.conversations]
      .find(value => value?.conversationId === conversationId);
    const email = String(conv?.email || state.currentUserEmail || "").trim().toLowerCase();
    if (!email) throw new Error("This saved conversation's email is unavailable.");
    const historyToken = await getHistoryAccessToken();
    const history = await liveApiFetch(`/api/chat/conversations?email=${encodeURIComponent(email)}&conversationId=${encodeURIComponent(conversationId)}`, {
      token: historyToken, cache: "no-store", signal: AbortSignal.timeout(30000),
    });
    const rows = history?.value;
    const matches = Array.isArray(rows) ? rows.filter(item =>
      (item.ConversationId || item.ConversationID) === conversationId &&
      (!conv?.spId || String(item.Id || item.ID) === String(conv.spId))) : [];
    if (matches.length !== 1 || !matches[0].resumeToken) throw new Error("The selected saved conversation could not be restored. Please reload Recent Conversations.");
    const itemId = matches[0].Id || matches[0].ID;
    const restored = await liveApiFetch(`/api/chat/conversations/${encodeURIComponent(conversationId)}/resume`, {
      method: "POST", token: null, body: { itemId, resumeToken: matches[0].resumeToken },
      cache: "no-store", signal: AbortSignal.timeout(15000),
    });
    if (restored?.conversationId !== conversationId || String(restored.itemId) !== String(itemId)) throw new Error("Restored conversation did not match the selected chat.");
    acceptRecoveredCustomerSession(conversationId, restored.token);
    if (conv) { conv.spId = itemId; conv.requiresExistingItem = true; }
    return restored.token;
  })().finally(() => automaticResumes.delete(conversationId));
  automaticResumes.set(conversationId, promise);
  return promise;
}

function validOriginalToken(conversationId, token) {
  try {
    const claims = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return claims.conversationId === conversationId && typeof claims.sessionId === "string" &&
      claims.sessionId.length > 0 && decodeJwtExpiry(token) > Date.now() + 60_000;
  } catch { return false; }
}

function sessionIdOf(token) {
  try { return JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).sessionId || ""; }
  catch { return ""; }
}

function retainResumeCredential(conversationId, token, confirmed = false) {
  if (!validOriginalToken(conversationId, token) || rejectedBindings.get(conversationId)?.has(sessionIdOf(token)) ||
      (!confirmed && resumeWrites.get(conversationId) === token)) return;
  resumeWrites.set(conversationId, token);
  void encryptStorageValue(JSON.stringify({ conversationId, customerSessionToken: token }))
    .then(async (encrypted) => {
      const previous = localStorage.getItem(RESUME_PREFIX + conversationId);
      if (previous && !confirmed) {
        try {
          const saved = JSON.parse(await decryptStorageValue(previous));
          if (saved.conversationId === conversationId && validOriginalToken(conversationId, saved.customerSessionToken)) {
            const claims = (value) => JSON.parse(atob(value.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
            if (claims(saved.customerSessionToken).sessionId !== claims(token).sessionId) return;
          }
        } catch {
          if (resumeWrites.get(conversationId) === token) resumeWrites.delete(conversationId);
          return; // Do not replace an unreadable recovery copy; allow a later retry.
        }
      }
      if (resumeWrites.get(conversationId) === token) localStorage.setItem(RESUME_PREFIX + conversationId, encrypted);
    }).catch(() => {
      if (resumeWrites.get(conversationId) === token) resumeWrites.delete(conversationId);
      // Preserve the previous encrypted copy. Never write a plaintext fallback.
    });
}

async function restoreOriginalCredential(conversationId) {
  if (resumeRestores.has(conversationId)) return resumeRestores.get(conversationId);
  const restore = (async () => {
    const candidates = [];
    try {
      const encrypted = localStorage.getItem(RESUME_PREFIX + conversationId);
      if (encrypted) candidates.push({ encrypted, checkpoint: false });
    } catch { /* Persistent storage can be disabled. */ }
    const shared = readSavedSharedCheckpoint(conversationId);
    if (shared) candidates.push({ encrypted: shared.encrypted, checkpoint: true });
    for (const candidate of candidates) {
      try {
        const saved = JSON.parse(await decryptStorageValue(candidate.encrypted));
        if (candidate.checkpoint && state.currentUserEmail && saved.email && saved.email !== state.currentUserEmail) continue;
        const sessions = candidate.checkpoint ? saved.credentials?.sessions || [] : [saved];
        const original = sessions.find((entry) => entry?.conversationId === conversationId &&
          validOriginalToken(conversationId, entry.customerSessionToken) &&
          !rejectedBindings.get(conversationId)?.has(sessionIdOf(entry.customerSessionToken)));
        if (original) return original.customerSessionToken;
      } catch { /* Leave failed/expired copies intact; try another existing copy. */ }
    }
    return "";
  })().finally(() => resumeRestores.delete(conversationId));
  resumeRestores.set(conversationId, restore);
  return restore;
}

export async function recoverRejectedCustomerSession(conversationId, rejectedToken) {
  const rejected = rejectedBindings.get(conversationId) || new Set();
  rejected.add(sessionIdOf(rejectedToken));
  rejectedBindings.set(conversationId, rejected);
  if (state.customerSessionToken === rejectedToken) {
    state.customerSessionToken = null;
    state.customerSessionConversationId = "";
  }
  try {
    const key = LIVE_SESSION_STORAGE_PREFIX + conversationId;
    if (JSON.parse(sessionStorage.getItem(key) || "null")?.customerSessionToken === rejectedToken) sessionStorage.removeItem(key);
  } catch { /* Do not discard any encrypted recovery copies. */ }
  const original = await restoreOriginalCredential(conversationId);
  if (!original || rejectedBindings.get(conversationId)?.has(sessionIdOf(original))) {
    return resumeSavedConversation(conversationId);
  }
  state.customerSessionToken = original;
  state.customerSessionConversationId = conversationId;
  storeCustomerSession(conversationId, original);
  onCustomerSessionReady();
  return original;
}

export function confirmCustomerSession(conversationId, token) {
  // Called only after the API has validated this binding for the selected item.
  retainResumeCredential(conversationId, token, true);
}

export function acceptRecoveredCustomerSession(conversationId, token) {
  if (!validOriginalToken(conversationId, token)) throw new Error("Invalid restored conversation credential");
  rejectedBindings.get(conversationId)?.delete(sessionIdOf(token));
  if (state.currentConversation?.conversationId === conversationId) {
    state.customerSessionToken = token;
    state.customerSessionConversationId = conversationId;
  }
  storeCustomerSession(conversationId, token);
  confirmCustomerSession(conversationId, token);
  onCustomerSessionReady();
}

function waitForSharedSession(conversationId) {
  if (sharedSessionWaiters.has(conversationId)) return sharedSessionWaiters.get(conversationId);
  const deadline = Date.now() + 10000;
  const promise = new Promise((resolve, reject) => {
    const check = () => {
      const token = readStoredCustomerSession(conversationId);
      if (token) {
        state.customerSessionToken = token;
        state.customerSessionConversationId = conversationId;
        onCustomerSessionReady();
        resolve(token);
      } else if (Date.now() >= deadline) {
        reject(new Error("The original customer session has not been shared or has expired."));
      } else setTimeout(check, 100);
    };
    check();
  }).finally(() => sharedSessionWaiters.delete(conversationId));
  sharedSessionWaiters.set(conversationId, promise);
  return promise;
}

export function decodeJwtExpiry(token) {
  try {
    const payload = JSON.parse(
      atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")),
    );
    return typeof payload.exp === "number" ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

export async function liveApiFetch(
  path,
  {
    method = "GET",
    body: payload,
    token = state.customerSessionToken,
    keepalive = false,
    signal,
    cache,
  } = {},
) {
  const headers = { Accept: "application/json" };
  if (payload !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(`${API_BASE_URL}${path}`, {
    method,
    headers,
    body: payload !== undefined ? JSON.stringify(payload) : undefined,
    keepalive,
    signal,
    cache,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(
      data?.error || `Request failed (${response.status})`,
    );
    error.status = response.status;
    throw error;
  }
  return data;
}

export function resetCustomerSession() {
  state.customerSessionToken = null;
  state.customerSessionConversationId = "";
  customerSessionPromise = null;
}

// POST /api/chat/session never refuses: every call mints a new sessionId. But the first
// sessionId to bind/escalate is stored on the conversation's HR365CAChats item, and any
// other session then gets 403 on escalate/message/end. Keep the original token in
// sessionStorage plus an encrypted resume copy; its existing expiry is unchanged.
export function readStoredCustomerSession(conversationId) {
  try {
    const stored = JSON.parse(
      sessionStorage.getItem(LIVE_SESSION_STORAGE_PREFIX + conversationId) ||
        "null",
    );
    const token =
      stored?.conversationId === conversationId
        ? stored.customerSessionToken
        : "";
    if (token && decodeJwtExpiry(token) > Date.now() + 60_000 &&
        !rejectedBindings.get(conversationId)?.has(sessionIdOf(token))) return token;
  } catch {
    // Storage blocked or unparseable: fall through to a fresh session.
  }
  return "";
}

function storeCustomerSession(conversationId, token) {
  try {
    sessionStorage.setItem(
      LIVE_SESSION_STORAGE_PREFIX + conversationId,
      JSON.stringify({ conversationId, customerSessionToken: token }),
    );
  } catch {
    // Ignore storage failures; the in-memory token still works until reload.
  }
  retainResumeCredential(conversationId, token);
}

// Reuse the original token for conversation/history/live requests. Existing saved
// chats may recover credentials but must never mint a replacement session binding.
export function ensureCustomerSession(conversationId, { allowCreate = true } = {}) {
  if (!conversationId)
    return Promise.reject(new Error("conversationId is not available yet"));
  if ([state.currentConversation, state.botConversation, state.liveConversation, ...state.conversations]
    .some((conv) => conv?.conversationId === conversationId && (conv.requiresExistingItem || conv.spId))) {
    allowCreate = false;
  }
  if (
    state.customerSessionToken &&
    state.customerSessionConversationId === conversationId &&
    decodeJwtExpiry(state.customerSessionToken) > Date.now() + 60_000 &&
    !rejectedBindings.get(conversationId)?.has(sessionIdOf(state.customerSessionToken))
  ) {
    retainResumeCredential(conversationId, state.customerSessionToken);
    return Promise.resolve(state.customerSessionToken);
  }
  if (
    customerSessionPromise &&
    customerSessionPromise.conversationId === conversationId
  ) {
    return customerSessionPromise;
  }

  const storedToken = readStoredCustomerSession(conversationId);
  if (storedToken) {
    state.customerSessionToken = storedToken;
    state.customerSessionConversationId = conversationId;
    retainResumeCredential(conversationId, storedToken);
    onCustomerSessionReady();
    return Promise.resolve(storedToken);
  }
  const promise = restoreOriginalCredential(conversationId).then(async (original) => {
    if (original) {
      return { token: original, restored: true };
    }
    if (!allowCreate) {
      return { token: await resumeSavedConversation(conversationId), restored: true };
    }
    if (state.sharedThreads.has(conversationId)) return { token: await waitForSharedSession(conversationId), restored: true };
    return liveApiFetch("/api/chat/session", {
      method: "POST",
      body: { conversationId },
      token: null,
    });
  })
    .then(async (data) => {
      if (!data?.token)
        throw new Error("Session response did not include a token");
      const selectedElsewhere = data.restored && state.currentConversation?.conversationId &&
        state.currentConversation.conversationId !== conversationId;
      if (!selectedElsewhere) {
        state.customerSessionToken = data.token;
        state.customerSessionConversationId = conversationId;
        onCustomerSessionReady();
      }
      storeCustomerSession(conversationId, data.token);
      void checkpointConversation();
      if (data.restored) return data.token;
      if (state.currentUserEmail || userName) await bindCustomerSession();
      return state.customerSessionToken;
    })
    .finally(() => {
      if (customerSessionPromise === promise) customerSessionPromise = null;
    });
  promise.conversationId = conversationId;
  customerSessionPromise = promise;
  return promise;
}

// Bind returns { bound: false } when the HR365CAChats item doesn't exist yet. That's
// expected (the widget creates the item); POST /escalate claims the session then.
// A 409 means the conversation is bound to a different session.
export async function bindCustomerSession() {
  if (!state.customerSessionToken) return;
  try {
    await liveApiFetch("/api/chat/bind", {
      method: "POST",
      body: {
        displayName: userName || null,
        email: state.currentUserEmail || null,
      },
    });
  } catch (error) {
    console.warn("Unable to bind live chat session", error);
  }
}
