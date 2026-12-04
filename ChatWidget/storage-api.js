// Storage transforms run on the API; no encryption key is shipped to the browser.
import { state } from "./state.js";
import { decodeJwtExpiry, liveApiFetch, readStoredCustomerSession } from "./customer-session.js";

let storageSessionToken = "";
let storageSessionPromise = null;

async function getStorageToken() {
  if (decodeJwtExpiry(state.customerSessionToken) > Date.now() + 60_000) {
    return state.customerSessionToken;
  }
  const conversationId = state.currentConversation?.conversationId ||
    state.customerSessionConversationId || state.directLine?.conversationId;
  const stored = conversationId && readStoredCustomerSession(conversationId);
  if (stored) return stored;
  if (decodeJwtExpiry(storageSessionToken) > Date.now() + 60_000) return storageSessionToken;
  if (!storageSessionPromise) {
    // This session is used only for storage transforms. Never bind it, persist a
    // conversation with it, or replace the active live-chat session with it.
    storageSessionPromise = liveApiFetch("/api/chat/session", {
      method: "POST",
      token: null,
      signal: AbortSignal.timeout(10000),
      cache: "no-store",
      body: { conversationId: `storage-${crypto.randomUUID()}` },
    }).then((data) => {
      if (!data?.token) throw new Error("Storage session unavailable");
      storageSessionToken = data.token;
      return storageSessionToken;
    }).finally(() => { storageSessionPromise = null; });
  }
  return storageSessionPromise;
}

async function transform(path, body, field) {
  const token = await getStorageToken();
  const data = await liveApiFetch(`/api/chat/storage/${path}`, {
    method: "POST", token, body,
    signal: AbortSignal.timeout(10000),
    cache: "no-store",
  });
  if (typeof data?.[field] !== "string") throw new Error("Invalid storage response");
  return data[field];
}

export function encryptStorageValue(value) {
  return transform("encrypt", { value }, "encryptedValue");
}

export function decryptStorageValue(encryptedValue) {
  return transform("decrypt", { encryptedValue }, "value");
}
