// Email verification dialog: work email, then code. Sent as Direct Line events, not chat messages.
import { state } from "./state.js";
import { composer, widget, input } from "./dom.js";
import { extractEmailFromText, normalizeEmail } from "./identity.js";
import { getActiveLiveAgentEmailGate } from "./live-email-gate.js";
import { checkpointConversation, isViewingLiveChat } from "./session-continuity.js";
import { cancelEdit } from "./composer.js";
import { hideLoading, showLoading } from "./messages.js";

// conversationId -> { step: "email" | "code", email, liveAgent }
const pending = new Map();
// False for an older bot: the email is then typed in the chat.
let emailStepSupported = false;
const requests = new Map();
const checkedConnections = new WeakMap();
let dialog;
let activeId = "";
let restoreVersion = 0;
// conversationId -> time when another code may be requested. Same wait as the bot, which
// enforces it. Kept over a refresh; holds no email or code.
const RESEND_WAIT_SECONDS = 30;
const RESEND_KEY = "cw-otp-resend-v1";
const resendAt = readResendTimes();
let resendTimer;

function readResendTimes() {
  try { return new Map(JSON.parse(sessionStorage.getItem(RESEND_KEY) || "[]")); }
  catch { return new Map(); } // Storage can be disabled.
}

function setResendWait(conversationId, seconds) {
  if (seconds) resendAt.set(conversationId, Date.now() + seconds * 1000);
  else if (!resendAt.delete(conversationId)) return;
  try { sessionStorage.setItem(RESEND_KEY, JSON.stringify([...resendAt])); } catch { /* Storage can be disabled. */ }
}

// Counts down on the Resend button and enables it when the wait is over.
function syncResendButton() {
  clearTimeout(resendTimer);
  const button = dialog?.querySelector('[data-action="resend"]');
  if (!button) return;
  const wait = (resendAt.get(activeId) || 0) - Date.now();
  button.textContent = wait > 0 ? `Resend in ${Math.ceil(wait / 1000)}s` : "Resend code";
  button.disabled = wait > 0 || dialog.dataset.busy === "true" || dialog.dataset.verified === "true";
  if (wait > 0) resendTimer = setTimeout(syncResendButton, wait % 1000 || 1000);
}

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

// While verification is pending, a bar that reopens the dialog replaces the composer.
export function syncVerificationLock() {
  if (!composer) return;
  const conv = state.currentConversation;
  const info = conv && !isViewingLiveChat() && conv.liveAgent?.status !== "closed"
    ? pending.get(conv.conversationId) : null;
  composer.classList.toggle("is-verification-locked", !!info);
  let bar = document.getElementById("cw-verification-lock");
  if (!info) { bar?.remove(); return; }
  cancelEdit();
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "cw-verification-lock";
    bar.className = "cw-closed-conversation cw-verification-lock";
    bar.setAttribute("role", "status");
    bar.append(document.createElement("span"), document.createElement("button"));
    bar.lastElementChild.type = "button";
    bar.lastElementChild.addEventListener("click", () => showOtpDialog());
    composer.insertAdjacentElement("beforebegin", bar);
  }
  bar.firstElementChild.textContent = info.liveAgent
    ? "Verify your email to connect with a live agent."
    : "Verify your email to continue.";
  bar.lastElementChild.textContent = info.step === "code" ? "Enter code" : "Verify email";
}

// Email confirmed, possibly in another tab.
export function clearVerification(conversationId = state.directLine?.conversationId) {
  setResendWait(conversationId, 0);
  if (!pending.delete(conversationId) || state.currentConversation?.conversationId !== conversationId) return;
  syncVerificationLock();
  if (activeId === conversationId && dialog?.dataset.verified !== "true") closeOtpDialog();
}

// Live agent needs an email. Returns false if the bot can only take it in the chat.
export function requestEmailInDialog(conversationId, botSupportsIt) {
  if (botSupportsIt) emailStepSupported = true;
  if (!emailStepSupported || state.currentConversation?.conversationId !== conversationId) return false;
  pending.set(conversationId, { step: "email", email: "", liveAgent: true });
  void checkpointConversation(); // keep the request after a refresh
  syncVerificationLock();
  showOtpDialog();
  return true;
}

function request(conv, operation, payload) {
  const connection = state.directLine;
  if (!conv?.conversationId || connection?.conversationId !== conv.conversationId) {
    return Promise.reject(new Error("This chat is reconnecting. Please try again."));
  }
  const requestId = crypto.randomUUID();
  const names = { status: "conversation/otpStatus", submitEmail: "conversation/otpSubmitEmail", verify: "conversation/otpSubmit", resend: "conversation/otpResend", changeEmail: "conversation/otpChangeEmail" };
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
        value: { requestId, ...payload },
        channelData: {
          clientPersistsConversation: true, sensitive: true, excludeFromTranscript: true, emailDialog: true, verificationInDialog: true,
          ...(getActiveLiveAgentEmailGate() ? { liveAgentEmailGate: true } : {}),
        },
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
  if (typeof value.emailRequired === "boolean") emailStepSupported = true;
  const isCurrent = state.currentConversation?.conversationId === conversationId;
  const gate = isCurrent ? getActiveLiveAgentEmailGate() : null;
  const liveAgent = value.gate === "live_agent" || !!gate;
  const previous = pending.get(conversationId);
  if (value.pending) pending.set(conversationId, { step: "code", email: value.email || "", liveAgent });
  else if (value.emailRequired) pending.set(conversationId, { step: "email", email: "", liveAgent });
  // The bot does not know this request until it gets the email, so keep the step here.
  else if (emailStepSupported && gate?.step === "email" && value.result !== "valid") {
    pending.set(conversationId, { step: "email", email: "", liveAgent: true });
  } else pending.delete(conversationId);
  if (!value.pending) setResendWait(conversationId, 0);
  else if (value.sent === true) setResendWait(conversationId, RESEND_WAIT_SECONDS);
  else if (value.cooldownSeconds > 0) setResendWait(conversationId, value.cooldownSeconds);
  // The bot allows a new code at once after these.
  else if (["expired", "locked", "not_found"].includes(value.result)) setResendWait(conversationId, 0);
  // Sent from the chat: the bot only announces the pending code.
  else if (!value.requestId && (!resendAt.has(conversationId) ||
    (previous?.step === "code" && previous.email !== (value.email || "")))) setResendWait(conversationId, RESEND_WAIT_SECONDS);
  if (!isCurrent) return;
  const info = pending.get(conversationId);
  // No answer comes before the email is verified; after that the bot answers the waiting question.
  if (info) hideLoading();
  else if (value.result === "valid" && value.answering === true) showLoading();
  if (info && emailStepSupported) {
    const step = info.step === "code" ? "verifying" : "email";
    if (gate) gate.step = step;
    // Restore a live-agent request that still needs its email; ignore replayed events.
    else if (value.gate === "live_agent" && value.requestId) state.liveAgentEmailGate = { conversationId, step };
  }
  syncVerificationLock();
  if (!info) {
    if (activeId !== conversationId) return;
    // Show success briefly, then close.
    if (value.result === "valid" && dialog?.open) {
      const card = dialog;
      card.querySelector('[role="status"]').textContent = "Email verified successfully. Continuing your conversation...";
      card.querySelector("input").readOnly = true;
      for (const button of card.querySelectorAll("button")) button.disabled = true;
      card.dataset.verified = "true";
      setTimeout(() => { if (dialog === card) closeOtpDialog(); }, 1500);
      return;
    }
    closeOtpDialog();
    return;
  }
  showOtpDialog();
  syncResendButton();
}

export function showOtpDialog() {
  const conv = state.currentConversation;
  const info = conv && pending.get(conv.conversationId);
  if (!info || !widget) return;
  // Clear a code typed into the chat input by mistake.
  if (/^\d{6}$/.test(input?.value?.trim() || "")) input.value = "";
  if (dialog && activeId === conv.conversationId) {
    if (dialog.dataset.step !== info.step || dialog.dataset.email !== info.email) renderStep(dialog, conv, info);
    else if (dialog.open) return;
    openCard(dialog);
    return;
  }
  closeOtpDialog();
  activeId = conv.conversationId;
  const card = document.createElement("dialog");
  dialog = card;
  card.className = "cw-otp-dialog";
  card.setAttribute("aria-labelledby", "cw-otp-title");
  card.setAttribute("aria-modal", "true");
  const dismiss = () => dismissCard(card);
  card.addEventListener("cancel", dismiss);
  // Escape closes only the dialog, not the widget.
  card.addEventListener("keydown", event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); dismiss(); } });
  renderStep(card, conv, info);
  (widget.querySelector(".cw-chat-column") || widget).appendChild(card);
  openCard(card);
}

function dismissCard(card) {
  if (card.dataset.step === "code") card.querySelector("input").value = "";
  if (card.open) card.close();
  document.querySelector("#cw-verification-lock button")?.focus();
}

const setStatus = (card, text) => { card.querySelector('[role="status"]').textContent = text; };
const setBusy = (card, value) => {
  card.dataset.busy = value ? "true" : "";
  // Read-only, not disabled: keeps the focus, so Escape still closes only the dialog.
  card.querySelector("input").readOnly = value;
  for (const button of card.querySelectorAll("button:not([data-action=close])")) button.disabled = value;
  if (card === dialog) syncResendButton();
};

function renderStep(card, conv, info) {
  card.dataset.step = info.step;
  card.dataset.email = info.email;
  card.dataset.busy = "";
  if (info.step === "email") renderEmailStep(card, conv, info);
  else renderCodeStep(card, conv, info);
  card.querySelector('[data-action="close"]').addEventListener("click", () => dismissCard(card));
}

function renderEmailStep(card, conv, info) {
  card.innerHTML = `<form novalidate><h3 id="cw-otp-title">Verify your email</h3>
    <p class="cw-otp-description"></p>
    <label>Work email<input name="email" type="email" inputmode="email" autocomplete="email" maxlength="254" placeholder="name@company.com" required></label>
    <p role="status" aria-live="polite"></p>
    <div class="cw-otp-actions"><button type="submit">Send code</button><button type="button" data-action="close">Close</button></div></form>`;
  card.querySelector(".cw-otp-description").textContent = info.liveAgent
    ? "To connect you with a live agent, we first need to verify your work email. We'll send a six-digit code to it."
    : "To keep your information secure, please verify your work email to continue. We'll send a six-digit code to it.";
  const field = card.querySelector("input");
  field.value = state.currentUserEmail || "";
  card.querySelector("form").addEventListener("submit", async event => {
    event.preventDefault();
    if (card.dataset.busy) return;
    const typed = normalizeEmail(field.value);
    if (!typed || extractEmailFromText(typed) !== typed) {
      setStatus(card, "Please enter a valid email address.");
      field.focus();
      return;
    }
    setBusy(card, true);
    setStatus(card, "Sending your code...");
    try {
      const result = await request(conv, "submitEmail", { email: typed });
      // handleOtpState already shows the next step.
      if (result.result === "code_sent") {
        if (!result.sent) setStatus(card, "A code was already sent. Please check your inbox.");
      } else if (result.result !== "valid") {
        setStatus(card, ({
          invalid_email: "Please enter a valid email address.",
          bad_domain: "That email address can't receive mail. Please check the spelling.",
          not_found: "Verification could not start. Please close this and try again.",
        })[result.result] || "We couldn't send a code right now. Please try again shortly.");
      }
    } catch (error) { setStatus(card, error.message || "Verification is unavailable. Please retry."); }
    finally { if (card.dataset.verified !== "true") setBusy(card, false); }
  });
}

function renderCodeStep(card, conv, info) {
  card.innerHTML = `<form><h3 id="cw-otp-title">Verify your email</h3>
    <p class="cw-otp-description"></p>
    <label>Verification code<input name="otp" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required></label>
    <p role="status" aria-live="polite"></p>
    <div class="cw-otp-actions"><button type="submit">Verify</button><button type="button" data-action="resend">Resend code</button><button type="button" data-action="change-email">Use a different email</button><button type="button" data-action="close">Close</button></div></form>`;
  card.querySelector(".cw-otp-description").textContent = `Enter the six-digit code sent to ${info.email || "your email"}. `;
  const field = card.querySelector("input");
  card.querySelector("form").addEventListener("submit", async event => {
    event.preventDefault();
    if (card.dataset.busy || !/^\d{6}$/.test(field.value.trim())) return;
    const code = field.value.trim();
    field.value = "";
    setBusy(card, true);
    setStatus(card, "Checking your code...");
    try {
      const result = await request(conv, "verify", { code });
      // Success is handled by handleOtpState.
      if (result.result === "valid" && result.pending === false) return;
      if (!result.pending) {
        handleOtpState(result, conv.conversationId);
        if (result.emailRequired) setStatus(card, result.result === "error"
          ? "We couldn't check that email right now. Please try again."
          : "That code is no longer valid. Please enter your email again.");
      } else setStatus(card, ({ invalid: "That code is incorrect. Please try again.", expired: "That code expired. Request a new code.", locked: "Too many incorrect attempts. Request a new code.", not_found: "Request a new code to continue." })[result.result] || "Verification could not finish. Please retry.");
    } catch (error) { setStatus(card, error.message || "Verification is unavailable. Please retry."); }
    finally { if (card.dataset.verified !== "true") setBusy(card, false); }
  });
  card.querySelector('[data-action="resend"]').addEventListener("click", async () => {
    if (card.dataset.busy) return;
    field.value = "";
    setBusy(card, true);
    try {
      const result = await request(conv, "resend");
      if (!result.pending) handleOtpState(result, conv.conversationId);
      else if (result.result === "error") setStatus(card, "Could not resend the code. Please try again.");
      else setStatus(card, result.sent ? "A new code was sent. It expires in five minutes." : "A code was already sent. Please check your inbox.");
    } catch (error) { setStatus(card, error.message || "Could not resend. Please retry."); }
    finally {
      setBusy(card, false);
      // The button is disabled now, so move on to the code field.
      if (card === dialog && card.open) field.focus();
    }
  });
  syncResendButton();
  // Back to the email step; an older bot asks in the chat.
  card.querySelector('[data-action="change-email"]').addEventListener("click", async () => {
    if (card.dataset.busy) return;
    field.value = "";
    setBusy(card, true);
    try {
      const result = await request(conv, "changeEmail");
      if (result.pending) { setStatus(card, "Could not change the email. Please try again."); return; }
      if (result.emailRequired) return;
      const gate = getActiveLiveAgentEmailGate();
      if (gate) {
        gate.step = "email";
        if (input) input.placeholder = "Enter your email address...";
      }
      handleOtpState(result, conv.conversationId);
      input?.focus();
    } catch (error) { setStatus(card, error.message || "Could not change the email. Please retry."); }
    finally { setBusy(card, false); }
  });
}

// show() instead of showModal() keeps the dialog inside the chat area.
function openCard(card) {
  if (!card.open) card.show();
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
