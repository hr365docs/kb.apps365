// Images shared in a live-agent chat (customer ⇄ agent). Files go to the API, which
// stores them on the conversation's HR365CAChats item; messages carry only
// { liveAttachmentId, name, contentType }. Images are downloaded with the
// conversation's customer session token and shown from blob URLs.
import { API_BASE_URL } from "./config.js";
import { state } from "./state.js";
import { ensureCustomerSession, readStoredCustomerSession } from "./customer-session.js";
import { fetchBotAttachment, isBotAttachmentId } from "./bot-attachments.js";
import { showToast } from "./ui-utils.js";

export const LIVE_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

// liveAttachmentId -> blob URL (kept for the page's lifetime; images are small).
const blobUrls = new Map();
const inFlight = new Map();

export function isLiveImageFile(file) {
  return Boolean(file) && LIVE_IMAGE_TYPES.includes(String(file.type || "").toLowerCase());
}

// Remembers the sender's local copy so their own image never has to be downloaded.
export function rememberLiveAttachmentUrl(liveAttachmentId, url) {
  if (liveAttachmentId && url && !blobUrls.has(liveAttachmentId)) blobUrls.set(liveAttachmentId, url);
}

// Server attachment meta -> widget activity attachment.
export function toWidgetAttachments(attachments) {
  return (Array.isArray(attachments) ? attachments : [])
    .filter((att) => att && (att.id || att.liveAttachmentId))
    .map((att) => ({
      name: String(att.name || "Image"),
      contentType: String(att.contentType || "image/png"),
      liveAttachmentId: String(att.liveAttachmentId || att.id),
    }));
}

async function readError(response) {
  try {
    const data = await response.json();
    if (data?.error) return String(data.error);
  } catch {
    /* not JSON */
  }
  return `Upload failed (${response.status})`;
}

// POST /api/escalation/escalate/:id/attachments with the raw image bytes.
export async function uploadLiveImage(conversationId, token, file, clientMessageId) {
  const response = await fetch(
    `${API_BASE_URL}/api/escalation/escalate/${encodeURIComponent(conversationId)}/attachments`,
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
        "Content-Type": file.type || "application/octet-stream",
        "X-File-Name": encodeURIComponent(file.name || "image"),
        ...(clientMessageId ? { "X-Client-Message-Id": clientMessageId } : {}),
      },
      body: file,
    },
  );
  if (!response.ok) throw new Error(await readError(response));
  const data = await response.json().catch(() => null);
  const attachment = data?.message?.attachments?.[0];
  if (!attachment?.id) throw new Error("The image was not saved. Please try again.");
  return { message: data.message, attachment };
}

// A token that can read this conversation's images, without creating anything.
export function tokenFor(conversationId) {
  if (!conversationId) return "";
  if (state.liveSession?.conversationId === conversationId && state.liveSession.token) {
    return state.liveSession.token;
  }
  if (state.customerSessionConversationId === conversationId && state.customerSessionToken) {
    return state.customerSessionToken;
  }
  return readStoredCustomerSession(conversationId);
}

function loadBlobUrl(conversationId, liveAttachmentId) {
  if (blobUrls.has(liveAttachmentId)) return Promise.resolve(blobUrls.get(liveAttachmentId));
  if (inFlight.has(liveAttachmentId)) return inFlight.get(liveAttachmentId);
  if (isBotAttachmentId(liveAttachmentId)) {
    const download = fetchBotAttachment(conversationId, liveAttachmentId)
      .then((blob) => {
        const url = URL.createObjectURL(blob);
        blobUrls.set(liveAttachmentId, url);
        return url;
      })
      .finally(() => inFlight.delete(liveAttachmentId));
    inFlight.set(liveAttachmentId, download);
    return download;
  }
  // A chat reopened from Recent Chats has no session in this tab yet: restore the saved one.
  const promise = Promise.resolve(tokenFor(conversationId) || ensureCustomerSession(conversationId, { allowCreate: false }))
    .then((token) => fetch(
      `${API_BASE_URL}/api/escalation/escalate/${encodeURIComponent(conversationId)}/attachments/${encodeURIComponent(liveAttachmentId)}`,
      { headers: { Authorization: `Bearer ${token}` } },
    ))
    .then(async (response) => {
      if (!response.ok) throw new Error(`Image request failed (${response.status})`);
      const blob = await response.blob();
      if (!String(blob.type).startsWith("image/")) throw new Error("Response was not an image");
      const url = URL.createObjectURL(blob);
      blobUrls.set(liveAttachmentId, url);
      return url;
    })
    .finally(() => inFlight.delete(liveAttachmentId));
  inFlight.set(liveAttachmentId, promise);
  return promise;
}

// Gets a sent message's file so it can be edited and sent again.
export async function loadAttachmentFile(conversationId, att) {
  const url = att.liveAttachmentId ? await loadBlobUrl(conversationId, att.liveAttachmentId) : att.contentUrl;
  if (!String(url || "").startsWith("blob:")) throw new Error("This attachment was not saved");
  const blob = await (await fetch(url)).blob();
  return new File([blob], att.name || "file", { type: att.contentType || blob.type });
}

// Fills every live-image placeholder under root. Failures leave a file-name card.
export function hydrateLiveAttachments(root, conversationId = state.currentConversation?.conversationId) {
  if (!root) return;
  // Documents sent to the bot are downloaded only when clicked.
  root.querySelectorAll("button[data-bot-file-id]").forEach((button) => {
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        const link = document.createElement("a");
        link.href = await loadBlobUrl(conversationId, button.dataset.botFileId);
        link.download = button.dataset.botFileName;
        link.click();
      } catch (error) {
        console.error("Unable to download attachment", error);
        showToast("Could not download this file. Please try again.");
      } finally {
        button.disabled = false;
      }
    });
  });
  root.querySelectorAll("img[data-live-attachment-id]").forEach((img) => {
    // Already showing (the sender's local copy) or already requested.
    if (img.dataset.liveHydrated || img.getAttribute("src")) return;
    img.dataset.liveHydrated = "1";
    const id = img.dataset.liveAttachmentId;
    const card = img.closest(".cw-live-attach");
    loadBlobUrl(conversationId, id)
      .then((url) => {
        img.src = url;
        card?.classList.remove("is-loading");
        const link = img.closest("a");
        if (link) link.href = url;
      })
      .catch(() => {
        card?.classList.remove("is-loading");
        card?.classList.add("is-failed");
      });
  });
}
