// Recent Conversations for visitors without an email (the API lists chats by email only).
// Kept after a refresh (encrypted, sessionStorage) and shared with other open tabs.
import { state } from "./state.js";
import { searchInput } from "./dom.js";
import { cloneConversationForStorage } from "./conversation-store.js";
import { renderHistoryList } from "./shell.js";
import { decryptStorageValue, encryptStorageValue } from "./storage-api.js";

const STORAGE_KEY = "cw-recent-chats-v1";
const CHANNEL_NAME = "cw-recent-chats-v1";
const MAX_CONVERSATIONS = 25; // same limit as the API
const MAX_CHARS = 300000; // stays below the API's 1 MiB limit

let channel;
let ready = false; // the open chat is restored
let stored = false; // the saved copy was read and may be replaced
let early = []; // lists received before ready
let savedText = "";
let announcedIds = "";
let writeVersion = 0;

// Only chats that already have their real id.
function snapshot({ withoutOpenChat = false } = {}) {
  const list = [];
  let size = 0;
  for (const conv of state.conversations) {
    if (!conv.conversationId || conv.email || !conv.messages?.length) continue;
    // The open chat is saved by the checkpoint.
    if (withoutOpenChat && conv.conversationId === state.currentConversation?.conversationId) continue;
    const { conversationIdPending, ...copy } = cloneConversationForStorage(conv, { includeContentUrl: true });
    const length = JSON.stringify(copy).length;
    if (size + length > MAX_CHARS) continue;
    size += length;
    list.push(copy);
    if (list.length === MAX_CONVERSATIONS) break;
  }
  return list;
}

function addMissing(list) {
  if (state.currentUserEmail || !Array.isArray(list)) return false;
  const known = new Set(state.conversations.map((conv) => conv.conversationId));
  let added = false;
  for (const conv of list) {
    if (typeof conv?.conversationId !== "string" || !conv.conversationId || conv.email ||
        !Array.isArray(conv.messages) || known.has(conv.conversationId)) continue;
    known.add(conv.conversationId);
    state.conversations.push(conv);
    added = true;
  }
  // Newest first, like the API.
  if (added) state.conversations.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
  return added;
}

function announce(list = snapshot()) {
  announcedIds = list.map((conv) => conv.conversationId).join();
  if (list.length) channel?.postMessage({ type: "list", list });
}

// Runs at startup so other tabs can answer before the list is shown.
export function requestRecentConversations({ freshVisit = false } = {}) {
  if (freshVisit) {
    try { sessionStorage.removeItem(STORAGE_KEY); } catch { /* Storage can be disabled. */ }
  }
  if (channel || typeof BroadcastChannel !== "function") return;
  channel = new BroadcastChannel(CHANNEL_NAME);
  channel.onmessage = ({ data }) => {
    if (data?.type === "request" && !state.currentUserEmail) announce();
    if (data?.type !== "list") return;
    if (!ready) early.push(data.list);
    else if (addMissing(data.list)) renderHistoryList(searchInput?.value || "");
  };
  channel.postMessage({ type: "request" });
}

// Adds chats from other tabs and from before a refresh. Returns false if the saved copy is unreadable.
export async function restoreRecentConversations() {
  ready = true;
  early.splice(0).forEach(addMissing);
  if (stored) return true;
  try {
    const encrypted = sessionStorage.getItem(STORAGE_KEY);
    if (encrypted) addMissing(JSON.parse(await decryptStorageValue(encrypted)));
    stored = true;
  } catch { /* Try again next time. */ }
  return stored;
}

// Runs with every checkpoint; saves only when the list changed.
export function saveRecentConversations() {
  if (state.currentUserEmail) {
    ++writeVersion;
    savedText = "";
    try { sessionStorage.removeItem(STORAGE_KEY); } catch { /* Storage can be disabled. */ }
    return;
  }
  if (!ready) return;
  const all = snapshot();
  if (all.map((conv) => conv.conversationId).join() !== announcedIds) announce(all);
  if (!stored) return;
  const others = snapshot({ withoutOpenChat: true });
  const text = others.length ? JSON.stringify(others) : "";
  if (text === savedText) return;
  savedText = text;
  const version = ++writeVersion;
  if (!text) {
    try { sessionStorage.removeItem(STORAGE_KEY); } catch { /* Storage can be disabled. */ }
    return;
  }
  void encryptStorageValue(text).then((encrypted) => {
    if (version === writeVersion) sessionStorage.setItem(STORAGE_KEY, encrypted);
  }).catch(() => {
    // Failed: try again at the next checkpoint.
    if (version === writeVersion) savedText = "";
  });
}
