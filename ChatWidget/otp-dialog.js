// OTP verification dialog. Codes travel as Direct Line events, never as chat messages.
import { state } from "./state.js";
import { widget, input } from "./dom.js";
import { getActiveLiveAgentEmailGate } from "./live-email-gate.js";

const pending = new Map();
const requests = new Map();
const checkedConnections = new WeakMap();
let dialog;
let activeId = "";
let restoreVersion = 0;

export function closeOtpDialog() {
  ++restoreVersion;
  if (dialog) {
    dialog.querySelector("input").value = "";
    if (dialog.open) dialog.close();
    dialog.remove();
    dialog = null;
  }
  activeId = "";
}
export function isOtpPending(conversationId) { return pending.has(conversationId); }

function request(conv, operation, code) {
  const connection = state.directLine;
  if (!conv?.conversationId || connection?.conversationId !== conv.conversationId) {
    return Promise.reject(new Error("This chat is reconnecting. Please try again."));
  }
  const requestId = crypto.randomUUID();
  const names = { status: "conversation/otpStatus", verify: "conversation/otpSubmit", resend: "conversation/otpResend", changeEmail: "conversation/otpChangeEmail" };
  return new Promise((resolve, reject) => {
    const finish = (error, result) => {
      const entry = requests.get(requestId);
      if (!entry) return;
      clearTimeout(entry.timer);
      requests.delete(requestId);
      error ? reject(error) : resolve(result);
    };
    requests.set(requestId, {
      conversationId: conv.conversationId, operation, finish,
      timer: setTimeout(() => finish(new Error("Verification did not respond. Please try again.")), operation === "status" ? 4000 : 20000),
    });
    try {
      // Posted directly so the code never enters the chat transcript.
      connection.postActivity({
        type: "event", name: names[operation], from: { id: state.userId },
        value: { requestId, ...(operation === "verify" ? { code } : {}) },
        channelData: { clientPersistsConversation: true, sensitive: true, excludeFromTranscript: true },
      }).subscribe({ error: () => finish(new Error("Could not submit verification. Please try again.")) });
    } catch { finish(new Error("Could not submit verification. Please try again.")); }
  });
}

// Handles OTP replies from the bot for the current conversation only.
export function handleOtpEvent(activity, conversationId) {
  if (activity?.type !== "event" || activity.from?.role !== "bot" ||
      !["conversation/otpState", "conversation/otpResult"].includes(activity.name)) return;
  const value = activity.value;
  if (!value || typeof value.pending !== "boolean" || !conversationId ||
      (activity.conversation?.id && activity.conversation.id !== conversationId)) return;
  if (typeof value.requestId === "string" && value.requestId) {
    const entry = requests.get(value.requestId);
    if (!entry || entry.conversationId !== conversationId) return;
    if (activity.name === "conversation/otpState" && entry.operation !== "status") return;
    if (activity.name === "conversation/otpResult" && value.operation !== entry.operation) return;
    // Ignore an inconsistent "valid but still pending" reply.
    if (entry.operation === "verify" && value.result === "valid" && value.pending) return;
    handleOtpState(value, conversationId);
    entry.finish(null, value);
  } else if (activity.name === "conversation/otpState") handleOtpState(value, conversationId);
}

export function handleOtpState(value, conversationId = state.directLine?.conversationId) {
  if (!conversationId || typeof value?.pending !== "boolean") return;
  if (value.pending) pending.set(conversationId, { email: value.email || "" });
  else pending.delete(conversationId);
  if (state.currentConversation?.conversationId !== conversationId) return;
  if (!value.pending) {
    if (activeId !== conversationId) return;
    // Show success briefly, then close.
    if (value.result === "valid" && dialog?.open) {
      const card = dialog;
      card.querySelector('[role="status"]').textContent = "Email verified successfully. Continuing your conversation...";
      for (const button of card.querySelectorAll("button")) button.disabled = true;
      card.dataset.verified = "true";
      setTimeout(() => { if (dialog === card) closeOtpDialog(); }, 1500);
      return;
    }
    closeOtpDialog();
    return;
  }
  showOtpDialog();
}

export function showOtpDialog() {
  const conv = state.currentConversation;
  const info = conv && pending.get(conv.conversationId);
  if (!info || !widget) return;
  // Clear a code typed into the chat input by mistake.
  if (/^\d{6}$/.test(input?.value?.trim() || "")) input.value = "";
  if (dialog && activeId === conv.conversationId) { if (!dialog.open) openCard(dialog); return; }
  closeOtpDialog();
  activeId = conv.conversationId;
  const card = document.createElement("dialog");
  dialog = card;
  card.className = "cw-otp-dialog";
  card.setAttribute("aria-labelledby", "cw-otp-title");
  card.setAttribute("aria-modal", "true");
  card.innerHTML = `<form><h3 id="cw-otp-title">Verify your email</h3>
    <p class="cw-otp-description"></p>
    <label>Verification code<input name="otp" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required></label>
    <p role="status" aria-live="polite"></p>
    <div class="cw-otp-actions"><button type="submit">Verify</button><button type="button" data-action="resend">Resend code</button><button type="button" data-action="change-email">Use a different email</button><button type="button" data-action="close">Close</button></div></form>`;
  card.querySelector(".cw-otp-description").textContent = `Enter the six-digit code sent to ${info.email || "your email"}. Your code will not appear in the conversation.`;
  const field = card.querySelector("input");
  const status = card.querySelector('[role="status"]');
  let busy = false;
  const setBusy = value => { busy = value; for (const button of card.querySelectorAll("button:not([data-action=close])")) button.disabled = value; };
  const dismiss = () => { field.value = ""; if (card.open) card.close(); };
  card.querySelector('[data-action="close"]').addEventListener("click", dismiss);
  card.addEventListener("cancel", dismiss);
  // Close on Escape without closing the widget.
  card.addEventListener("keydown", event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); dismiss(); } });
  card.querySelector("form").addEventListener("submit", async event => {
    event.preventDefault();
    if (busy || !/^\d{6}$/.test(field.value.trim())) return;
    const code = field.value.trim();
    field.value = "";
    setBusy(true);
    status.textContent = "Checking your code...";
    try {
      const result = await request(conv, "verify", code);
      // Success is handled by handleOtpState.
      if (result.result === "valid" && result.pending === false) return;
      if (!result.pending) handleOtpState(result, conv.conversationId);
      else status.textContent = ({ invalid: "That code is incorrect. Please try again.", expired: "That code expired. Request a new code.", locked: "Too many incorrect attempts. Request a new code.", not_found: "Request a new code to continue." })[result.result] || "Verification could not finish. Please retry.";
    } catch (error) { status.textContent = error.message || "Verification is unavailable. Please retry."; }
    finally { if (card.dataset.verified !== "true") setBusy(false); }
  });
  card.querySelector('[data-action="resend"]').addEventListener("click", async () => {
    if (busy) return;
    field.value = "";
    setBusy(true);
    try {
      const result = await request(conv, "resend");
      if (!result.pending) handleOtpState(result, conv.conversationId);
      else if (result.result === "error") status.textContent = "Could not resend the code. Please try again.";
      else status.textContent = result.sent ? "A new code was sent. It expires in five minutes." : `Please wait ${result.cooldownSeconds || 30} seconds before requesting another code.`;
    } catch (error) { status.textContent = error.message || "Could not resend. Please retry."; }
    finally { setBusy(false); }
  });
  // Cancel this code; the bot asks for a new email in the chat.
  card.querySelector('[data-action="change-email"]').addEventListener("click", async () => {
    if (busy) return;
    field.value = "";
    setBusy(true);
    try {
      const result = await request(conv, "changeEmail");
      if (result.pending) { status.textContent = "Could not change the email. Please try again."; return; }
      const gate = getActiveLiveAgentEmailGate();
      if (gate) {
        gate.step = "email";
        if (input) input.placeholder = "Enter your email address...";
      }
      handleOtpState(result, conv.conversationId);
      input?.focus();
    } catch (error) { status.textContent = error.message || "Could not change the email. Please retry."; }
    finally { setBusy(false); }
  });
  (widget.querySelector(".cw-chat-column") || widget).appendChild(card);
  openCard(card);
}

// show() instead of showModal() keeps the dialog inside the chat area.
function openCard(card) {
  card.show();
  card.querySelector("input")?.focus();
}

export async function restoreOtpDialog(conv = state.currentConversation) {
  const connection = state.directLine;
  if (!conv?.conversationId || !connection || connection.conversationId !== conv.conversationId) return;
  if (isOtpPending(conv.conversationId)) showOtpDialog();
  if (checkedConnections.get(connection) === conv.conversationId) return;
  checkedConnections.set(connection, conv.conversationId);
  const version = ++restoreVersion;
  try {
    const result = await request(conv, "status");
    if (version !== restoreVersion || state.currentConversation?.conversationId !== conv.conversationId) return;
    handleOtpState(result, conv.conversationId);
  } catch { /* Status unavailable; chat continues normally. */ }
}
