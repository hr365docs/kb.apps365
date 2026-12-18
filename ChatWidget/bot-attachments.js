// Files sent to the bot. Direct Line delivers them to the bot; this module also stores
// them on the conversation's HR365CAChats item, so they can be shown again when the chat
// is reopened. The message keeps { liveAttachmentId: "bot-<guid>", name, contentType }.
import { API_BASE_URL, canUseRemotePersistence } from "./config.js";
import { state } from "./state.js";
import { normalizeEmail } from "./identity.js";
import { ensureCustomerSession, recoverRejectedCustomerSession } from "./customer-session.js";
import { rememberLiveAttachmentUrl, tokenFor } from "./live-attachments.js";
import { showToast } from "./ui-utils.js";

// Files waiting for their conversation item to exist: { conv, messageId, index, name, url }.
const pending = [];
const uploading = new Set(); // conversationIds

export function isBotAttachmentId(id) {
  return String(id || "").startsWith("bot-");
}

// Called once per sent message. The upload starts after the next successful save.
export function queueBotAttachments(conv, message) {
  if (!canUseRemotePersistence || !conv) return;
  message.attachments.forEach((att, index) => {
    if (!String(att.contentUrl || "").startsWith("blob:")) return;
    pending.push({ conv, messageId: message.id, index, name: att.name || "file", url: att.contentUrl });
  });
}

function knownCopies(conversationId) {
  return [state.currentConversation, state.botConversation, state.liveConversation, ...state.conversations]
    .filter((conv) => conv?.conversationId === conversationId);
}

function attachmentRequest(conversationId, path, token, options = {}) {
  const conv = knownCopies(conversationId)[0];
  const query = conv?.spId ? `?itemId=${encodeURIComponent(conv.spId)}` : "";
  return fetch(
    `${API_BASE_URL}/api/chat/conversations/${encodeURIComponent(conversationId)}/attachments${path}${query}`,
    {
      ...options,
      headers: {
        ...options.headers,
        Authorization: `Bearer ${token}`,
        "X-User-Email": encodeURIComponent(normalizeEmail(conv?.email || state.currentUserEmail)),
      },
      signal: AbortSignal.timeout(60000),
    },
  );
}

async function uploadFile(entry, token) {
  const file = await (await fetch(entry.url)).blob();
  for (let attempt = 1; ; attempt++) {
    let response = null;
    try {
      response = await attachmentRequest(entry.conv.conversationId, "", token, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/octet-stream",
          "X-File-Name": encodeURIComponent(entry.name),
        },
        body: file,
      });
    } catch (error) {
      if (attempt > 1) throw error;
    }
    if (response?.ok) {
      const attachment = (await response.json()).attachment;
      if (!isBotAttachmentId(attachment?.id)) throw new Error("The attachment was not saved");
      return attachment;
    }
    // Retry once, and only when the same request could succeed.
    if (response && (response.status < 500 || attempt > 1)) {
      throw new Error(`Attachment upload failed (${response.status})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
}

function setStoredAttachment(att, { id, contentType }) {
  att.liveAttachmentId = id;
  att.contentType = contentType;
  // Temporary browser URLs stop working after a refresh, so they are never saved.
  delete att.contentUrl;
  delete att.thumbnailUrl;
}

// Runs after a conversation save. One file at a time: parallel writes to the same
// SharePoint item conflict. save(conv) stores the ids on the original message.
export async function uploadPendingBotAttachments(conv, token, save) {
  const conversationId = conv.conversationId;
  if (!conversationId || uploading.has(conversationId)) return;
  const next = () => pending.find((entry) => entry.conv.conversationId === conversationId);
  if (!next()) return;

  uploading.add(conversationId);
  const failed = [];
  try {
    for (let entry = next(); entry; entry = next()) {
      try {
        const saved = await uploadFile(entry, token);
        rememberLiveAttachmentUrl(saved.id, entry.url);
        // Recent Chats can hold a reloaded copy of the same conversation.
        for (const copy of new Set([entry.conv, ...knownCopies(conversationId)])) {
          const att = copy.messages.find((m) => m.id === entry.messageId)?.attachments?.[entry.index];
          if (att) setStoredAttachment(att, saved);
        }
      } catch (error) {
        console.error("Unable to save attachment", error);
        failed.push(entry.name);
      }
      pending.splice(pending.indexOf(entry), 1);
      if (next()?.messageId !== entry.messageId) {
        save(entry.conv).catch((error) => console.error("Unable to save attachment ids", error));
      }
    }
  } finally {
    uploading.delete(conversationId);
  }
  if (failed.length) {
    showToast(`The assistant received ${failed.map((name) => `"${name}"`).join(", ")}, but it couldn't be saved to your chat history.`);
  }
}

// Another tab's copy of a message may already know the stored ids.
export function mergeBotAttachmentIds(message, remote) {
  if (!message?.attachments?.length || message.attachments.length !== remote.attachments?.length) return;
  message.attachments.forEach((att, index) => {
    const other = remote.attachments[index];
    if (!att.liveAttachmentId && isBotAttachmentId(other?.liveAttachmentId)) {
      setStoredAttachment(att, { id: other.liveAttachmentId, contentType: other.contentType });
    }
  });
}

export async function fetchBotAttachment(conversationId, attachmentId) {
  const path = `/${encodeURIComponent(attachmentId)}`;
  let token = tokenFor(conversationId) || await ensureCustomerSession(conversationId, { allowCreate: false });
  let response = await attachmentRequest(conversationId, path, token);
  if (response.status === 401 || response.status === 403) {
    const error = (await response.json().catch(() => null))?.error;
    // Same recovery rule as reconnecting a saved chat.
    if (response.status === 401 || error === "Conversation is bound to a different session") {
      token = await recoverRejectedCustomerSession(conversationId, token);
      response = await attachmentRequest(conversationId, path, token);
    }
  }
  if (!response.ok) throw new Error(`Attachment request failed (${response.status})`);
  return response.blob();
}
