// Message composer: input, attachments, send.
import { FLOATING_WIDGET_SOURCE, normalizeConversationSource } from "./conversation-persistence.mjs";
import { MAX_FILE_SIZE, VERIFYING_INPUT_PLACEHOLDER } from "./config.js";
import { state } from "./state.js";
import { composer, fileInput, filePreviews, input, sendBtn } from "./dom.js";
import { extractEmailFromText, initializeUserIdentity } from "./identity.js";
import { blockedByOffline, convertImage, escapeHtml, fluentIconHtml, formatFileSize, getFileExtension, showToast } from "./ui-utils.js";
import { hideLoading } from "./messages.js";
import { ensureWebChatInitialized, prepareBotConversation, recordStoppedResponse, restoreSession } from "./directline.js";
import { isViewingLiveChat } from "./session-continuity.js";
import { getActiveLiveAgentEmailGate } from "./live-email-gate.js";
import { appendLiveNotice, handleLiveAgentSend, isConversationClosed, restoreLiveAgentSession } from "./live-agent.js";
import { getActivityMetadata } from "./client-metadata.js";
import { isOtpPending, showOtpDialog } from "./otp-dialog.js";
import { StopFilled, SendFilled, hydrateIcons } from "./icons.js";

// Returns true when the message was handed to WebChat.
export function sendMessage(text, additionalChannelData = {}) {
  if (!state.store || !text) return false;
  if (isConversationClosed()) return false;

  state.store.dispatch({
    type: "WEB_CHAT/SEND_MESSAGE",
    payload: {
      text,
      channelData: {
        ...getActivityMetadata(),
        cwMessageId: crypto.randomUUID(),
        ...additionalChannelData,
      },
    },
  });
  return true;
}

export function addPendingFiles(fileList, { fromEdit = false } = {}) {
  if (!fileList?.length) return;

  Array.from(fileList).forEach((file) => {
    if (file.size > MAX_FILE_SIZE) {
      showToast(
        `"${file.name}" is too large (${formatFileSize(file.size)}). Max 4 MB.`,
      );
      return;
    }

    const isImage = file.type.startsWith("image/");
    state.pendingFiles.push({
      id: "pf-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7),
      file,
      previewUrl: isImage ? URL.createObjectURL(file) : null,
      fromEdit,
    });
  });

  if (fileInput) fileInput.value = "";
  renderFilePreviews();
  if (filePreviews) filePreviews.scrollLeft = filePreviews.scrollWidth;
  updateSendButton();
  input?.focus();
}

// Copied photos arrive as PNG, which is much larger than the original: make them fit the limit.
async function fitPastedImage(file) {
  for (const quality of [0.9, 0.75, 0.5]) {
    const jpeg = await convertImage(file, "image/jpeg", quality);
    if (jpeg.size <= MAX_FILE_SIZE) {
      return new File([jpeg], file.name.replace(/\.\w+$/, "") + ".jpg", { type: jpeg.type });
    }
  }
  return file; // still too large: addPendingFiles tells the user
}

async function addPastedImages(files) {
  if (files.some((file) => file.size > MAX_FILE_SIZE)) {
    files = await Promise.all(files.map((file) =>
      file.size > MAX_FILE_SIZE ? fitPastedImage(file).catch(() => file) : file));
  }
  addPendingFiles(files);
}

function removePendingFile(id) {
  const item = state.pendingFiles.find((f) => f.id === id);
  if (item?.previewUrl) URL.revokeObjectURL(item.previewUrl);
  state.pendingFiles = state.pendingFiles.filter((f) => f.id !== id);
  renderFilePreviews();
  updateSendButton();
}

// Replaces the edited message's files; files the user added stay.
function setEditedFiles(files) {
  state.pendingFiles.filter((item) => item.fromEdit).forEach((item) => removePendingFile(item.id));
  addPendingFiles(files, { fromEdit: true });
}

function showEditBar() {
  if (!composer || document.getElementById("cw-edit-bar")) return;
  const bar = document.createElement("div");
  bar.id = "cw-edit-bar";
  bar.className = "cw-edit-bar";
  bar.innerHTML = `
      <span class="cw-edit-bar-label" role="status">${fluentIconHtml("edit")}Editing message</span>
      <button type="button" class="cw-edit-bar-cancel" title="Cancel editing (Esc)">Cancel</button>
    `;
  bar.querySelector("button").addEventListener("click", () => cancelEdit({ focus: true }));
  hydrateIcons(bar);
  composer.insertAdjacentElement("beforebegin", bar);
}

// Edit: loads a sent message's text and files into the composer.
export function beginEdit(text, files) {
  if (!input) return;
  // Editing a second message keeps the first draft.
  state.messageEdit = state.messageEdit || { draft: input.value };
  input.value = text;
  setEditedFiles(files);
  showEditBar();
  input.focus();
  updateSendButton();
}

// Ends editing and leaves the composer as it is.
export function finishEdit() {
  state.messageEdit = null;
  document.getElementById("cw-edit-bar")?.remove();
}

// Ends editing and restores the draft. Returns false if nothing was being edited.
export function cancelEdit({ focus = false } = {}) {
  if (!state.messageEdit) return false;
  const { draft } = state.messageEdit;
  finishEdit();
  setEditedFiles([]);
  input.value = draft;
  updateSendButton();
  if (focus) input.focus();
  return true;
}

export function clearPendingFiles() {
  state.pendingFiles.forEach((item) => {
    if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
  });
  state.pendingFiles = [];
  renderFilePreviews();
  updateSendButton();
}

function renderFilePreviews() {
  if (!filePreviews) return;

  if (!state.pendingFiles.length) {
    filePreviews.hidden = true;
    filePreviews.innerHTML = "";
    composer?.classList.remove("has-files");
    return;
  }

  filePreviews.hidden = false;
  composer?.classList.add("has-files");

  filePreviews.innerHTML = state.pendingFiles
    .map((item) => {
      const { file, previewUrl, id } = item;
      const ext = getFileExtension(file.name);

      if (previewUrl) {
        return `
            <div class="cw-preview-card" data-id="${escapeHtml(id)}">
              <button type="button" class="cw-preview-remove" aria-label="Remove ${escapeHtml(file.name)}">&times;</button>
              <img src="${escapeHtml(previewUrl)}" alt="${escapeHtml(file.name)}" />
            </div>
          `;
      }

      return `
          <div class="cw-preview-card cw-preview-card--file" data-id="${escapeHtml(id)}">
            <button type="button" class="cw-preview-remove" aria-label="Remove ${escapeHtml(file.name)}">&times;</button>
            <span class="cw-preview-file-ext">${escapeHtml(ext)}</span>
            <span class="cw-preview-file-name">${escapeHtml(file.name)}</span>
          </div>
        `;
    })
    .join("");

  filePreviews.querySelectorAll(".cw-preview-remove").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      const card = e.target.closest(".cw-preview-card");
      if (card?.dataset.id) removePendingFile(card.dataset.id);
    });
  });
}

// True while the AI bot is answering a question and that answer can be stopped. Not during a
// live chat, the live-agent email check or a pending OTP: those are verification steps, not answers.
export function canStopGeneration() {
  return state.isWaitingForResponse &&
    !!state.store &&
    !isViewingLiveChat() &&
    !getActiveLiveAgentEmailGate() &&
    !isOtpPending(state.currentConversation?.conversationId);
}

// Stop button (the send button while the bot is answering). The bot aborts the answer and drops
// anything it would still send; a "You stopped this response." note is shown and saved, and the
// composer is free for the next question right away.
export function stopGeneration() {
  if (!canStopGeneration()) return;
  state.store.dispatch({
    type: "WEB_CHAT/SEND_EVENT",
    payload: { name: "conversation/cancelGeneration", value: {} },
  });
  recordStoppedResponse();
  hideLoading();
  updateSendButton();
  input?.focus();
}

export async function handleSend(source = FLOATING_WIDGET_SOURCE) {
  // The live chat in this conversation has ended; it accepts no further messages.
  if (isConversationClosed()) {
    showToast("This conversation has ended. Start a new conversation to continue.");
    return;
  }
  if (isOtpPending(state.currentConversation?.conversationId)) {
    showOtpDialog();
    return;
  }
  // Offline: keep the text and files so the user can retry.
  if (blockedByOffline()) return;
  await restoreSession();
  if (isViewingLiveChat() && !state.liveAgentActive) {
    if (!state.liveSession && state.currentConversation) await restoreLiveAgentSession(state.currentConversation);
  }
  if (isViewingLiveChat() && !state.liveAgentActive) {
    showToast("Live chat is reconnecting. Please try again shortly.");
    return;
  }
  if (isViewingLiveChat() && state.liveAgentActive) {
    await handleLiveAgentSend();
    return;
  }
  if (state.isReconnectingConversation) {
    showToast("This saved chat is reconnecting. Please try again shortly.");
    return;
  }
  if (state.currentConversation?.conversationId && !state.store) {
    try { if (!await prepareBotConversation()) return; }
    catch (error) {
      showToast("Could not reconnect to this saved chat. Please try again.");
      return;
    }
  }

  // LIVE AGENT EMAIL GATE: the email goes to the bot, which checks the customer and
  // runs OTP verification. Escalation starts once it replies "Welcome back!".
  const emailGate = getActiveLiveAgentEmailGate();
  if (emailGate?.step === "email") {
    const text = input.value.trim();

    if (!text) return;

    if (!extractEmailFromText(text)) {
      appendLiveNotice("Please enter a valid email address.");
      input.focus();
      return;
    }
    if (state.isWaitingForResponse) {
      showToast("Please wait for the current response to finish.");
      return;
    }

    emailGate.step = "verifying";
    input.value = "";
    finishEdit();
    input.placeholder = VERIFYING_INPUT_PLACEHOLDER;
    // handleNewMessage picks the email up from the outgoing message.
    if (!state.currentConversation) {
      state.nextConversationSource = normalizeConversationSource(source);
    }
    sendMessage(text, { liveAgentEmailGate: true });
    updateSendButton();
    input.focus();
    return;
  }
  // ---- Direct Line (AI bot) path below: unchanged ----
  if (state.isWaitingForResponse) {
    // Enter, a quick reply or ask() while the bot is answering: never stops the answer by itself.
    showToast(canStopGeneration()
      ? "Press Stop to end the current response, then send your question."
      : "Please wait for the current response to finish.");
    return;
  }
  if (!input.value.trim() && !state.pendingFiles.length) return;

  try {
    await initializeUserIdentity();
    if (!await prepareBotConversation()) return;
    if (isOtpPending(state.currentConversation?.conversationId)) { showOtpDialog(); return; }
  } catch {
    if (!blockedByOffline()) showToast("Chat is still loading. Please try again.");
    return;
  }
  // The connection may have dropped during the wait above.
  if (blockedByOffline()) return;
  // Another message was sent meanwhile: keep the typed text.
  if (state.isWaitingForResponse) return;
  // Read the input only now, so a double click sends it once.
  const text = input.value.trim();
  const filesToSend = [...state.pendingFiles];
  if (!text && !filesToSend.length) return;

  input.value = "";
  clearPendingFiles();
  finishEdit();
  if (!state.currentConversation) {
    state.nextConversationSource = normalizeConversationSource(source);
  }

  try {
    if (filesToSend.length) {
      // One activity carries the text and the files, so the agent answers the user's
      // question about the files in the same turn. (WEB_CHAT/SEND_FILES expects
      // { files: [{ name, url, size }] }, not raw File objects, so it is not used.)
      // Direct Line uploads each blob and the agent receives it as an attachment.
      state.store.dispatch({
        type: "WEB_CHAT/SEND_MESSAGE",
        payload: {
          ...(text ? { text } : {}),
          attachments: filesToSend.map((item) => ({ blob: item.file })),
          channelData: {
            ...getActivityMetadata(),
            cwMessageId: crypto.randomUUID(),
            ...(getActiveLiveAgentEmailGate()
              ? { liveAgentEmailGate: true }
              : {}),
          },
        },
      });
    } else if (text) {
      // While a live-agent email check is in progress (OTP, resend, re-entered email),
      // keep telling the bot the request came from "Talk to a live agent".
      sendMessage(
        text,
        getActiveLiveAgentEmailGate() ? { liveAgentEmailGate: true } : {},
      );
    }
  } catch {
    if (!state.currentConversation) {
      state.nextConversationSource = FLOATING_WIDGET_SOURCE;
    }
    hideLoading();
    showToast("Could not send your message. Try again.");
  }

  updateSendButton();
  input.focus();
}

export function handleAttachClick() {
  fileInput?.click();
}

export function autoResizeInput() {
  if (!input) return;
  const min = input.classList.contains("cw-composer-input")
    ? state.isExpanded
      ? 45
      : 52
    : 0;
  input.style.height = "auto";
  const h = Math.max(min, input.scrollHeight + 2);
  input.style.height = Math.min(h, 160) + "px";
}

export function updateSendButton() {
  autoResizeInput();
  if (!sendBtn || !input) return;
  const stopping = canStopGeneration();
  const canSend = stopping || (
    !isConversationClosed() &&
    (!state.isReconnectingConversation || isViewingLiveChat()) &&
    !state.isWaitingForResponse &&
    (input.value.trim().length > 0 || state.pendingFiles.length > 0));
  const icon = sendBtn.querySelector(".cw-fluent-icon");
  if (icon) {
    icon.innerHTML = stopping ? StopFilled : SendFilled;
    icon.dataset.hydrated = "true"; // hydrateIcons must not put the send icon back over Stop
  }
  sendBtn.setAttribute("aria-label", stopping ? "Stop generating response" : "Send message");
  sendBtn.title = stopping ? "Stop generating response" : "Send message";
  sendBtn.disabled = !canSend;
}

// Runs once at startup (same position in the init sequence as before): makes programmatic
// input.value assignments resize the textarea.
export function initComposerInput() {
  // Browsers expose copied screenshots as image files on the clipboard. Route
  // them through the same pending-file path as the attachment picker so they
  // get the existing preview, size check, and send behavior.
  input?.addEventListener("paste", (event) => {
    const clipboard = event.clipboardData;
    if (!clipboard) return;

    const pastedImages = [];
    const items = Array.from(clipboard.items || []);
    items.forEach((item, index) => {
      if (item.kind !== "file" || !item.type.startsWith("image/")) return;
      const file = item.getAsFile();
      if (!file) return;

      const extension = file.type.split("/")[1]?.replace("jpeg", "jpg") || "png";
      const name = file.name || `pasted-image-${Date.now()}-${index + 1}.${extension}`;
      pastedImages.push(file.name ? file : new File([file], name, { type: file.type }));
    });

    // Some browsers populate files without exposing matching clipboard items.
    if (!pastedImages.length) {
      Array.from(clipboard.files || []).forEach((file, index) => {
        if (!file.type.startsWith("image/")) return;
        const extension = file.type.split("/")[1]?.replace("jpeg", "jpg") || "png";
        const name = file.name || `pasted-image-${Date.now()}-${index + 1}.${extension}`;
        pastedImages.push(file.name ? file : new File([file], name, { type: file.type }));
      });
    }

    if (!pastedImages.length) return;
    event.preventDefault();
    void addPastedImages(pastedImages);
  });

  if (input && input.tagName === "TEXTAREA") {
    const valueDesc = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    );
    Object.defineProperty(input, "value", {
      configurable: true,
      get() {
        return valueDesc.get.call(this);
      },
      set(v) {
        valueDesc.set.call(this, v);
        autoResizeInput();
      },
    });
  }
}
