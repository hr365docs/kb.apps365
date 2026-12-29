// Current user identity (email/name) and the email-capture identity switch.
import { USER_EMAIL_STORAGE_KEY, defaultUserId, defaultUserName } from "./config.js";
import { state } from "./state.js";
import { searchInput } from "./dom.js";
import { loadConversations } from "./conversation-store.js";
import { bindCustomerSession } from "./customer-session.js";
import { renderHistoryList } from "./shell.js";
import { decryptStorageValue, encryptStorageValue } from "./storage-api.js";

export function normalizeEmail(value) {
  return String(value || "")
    .trim()
    .toLowerCase();
}

let identityInitialization = null;
let emailWriteVersion = 0;

export function initializeUserIdentity() {
  if (identityInitialization) return identityInitialization;
  identityInitialization = (async () => {
    if (state.currentUserEmail) return;
    const version = emailWriteVersion;
    const stored = localStorage.getItem(USER_EMAIL_STORAGE_KEY);
    if (!stored) return;
    const email = normalizeEmail(await decryptStorageValue(stored));
    // A newly entered email takes precedence over a delayed restoration.
    if (version !== emailWriteVersion || state.currentUserEmail) return;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return;
    applyUserEmailIdentity(email, { persist: false, reloadHistory: false });
  })().catch(() => {
    // Keep ciphertext intact and allow a later history load to retry.
    identityInitialization = null;
  });
  return identityInitialization;
}

export function hasStoredUserEmail() {
  try { return !!localStorage.getItem(USER_EMAIL_STORAGE_KEY); }
  catch { return false; }
}

export function setStoredUserEmail(email) {
  const normalized = normalizeEmail(email);
  const version = ++emailWriteVersion;
  void (async () => {
    if (!normalized) {
      localStorage.removeItem(USER_EMAIL_STORAGE_KEY);
      return;
    }
    const encrypted = await encryptStorageValue(normalized);
    if (version === emailWriteVersion) {
      localStorage.setItem(USER_EMAIL_STORAGE_KEY, encrypted);
    }
  })().catch(() => {
    // API/storage failures must not overwrite the previous ciphertext.
  });
  return normalized;
}

function getCurrentUserProfile() {
  const context = window._spPageContextInfo || {};
  const email = normalizeEmail(
    context.userEmail || window.CW_USER_EMAIL || "",
  );
  const login = String(
    context.userLoginName || window.CW_USER_LOGIN || "",
  ).trim();
  const name =
    String(
      context.userDisplayName || window.CW_USER_NAME || defaultUserName,
    ).trim() || defaultUserName;
  const id = email || login || defaultUserId;
  // Only a real directory GUID (signed-in SharePoint page); anonymous visitors get none.
  const guid = String(context.aadUserId || window.CW_USER_GUID || "").trim();

  return {
    id,
    email,
    name,
    guid,
  };
}

export const currentUser = getCurrentUserProfile();
state.userId = currentUser.id;
state.currentUserEmail = currentUser.email;
export const userName = currentUser.name;

export function extractEmailFromText(text) {
  const match = String(text || "").match(
    /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i,
  );
  return match ? normalizeEmail(match[0]) : "";
}

export function applyUserEmailIdentity(
  email,
  { persist = true, reloadHistory = true } = {},
) {
  const normalized = normalizeEmail(email);
  if (!normalized || normalized === normalizeEmail(state.currentUserEmail))
    return false;

  state.currentUserEmail = normalized;
  state.userId = normalized;

  if (persist) {
    setStoredUserEmail(normalized);
  }

  // Identity reaches the live-chat server as soon as it's known, but only if a
  // customer session already exists (bot-only chats never create one).
  if (state.customerSessionToken) {
    void bindCustomerSession();
  }

  state.conversationLoadPromise = null;
  if (reloadHistory) {
    Promise.resolve().then(() => {
      void state.conversationSaveQueue
        .then(() => loadConversations(true))
        .then(() => {
          renderHistoryList(searchInput?.value || "");
        });
    });
  }

  return true;
}
