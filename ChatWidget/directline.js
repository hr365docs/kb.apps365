// Direct Line / WebChat lifecycle and the conversation flow built on it (new/load/restore, incoming activities).
import { FLOATING_WIDGET_SOURCE, normalizeConversationSource } from "./conversation-persistence.mjs";
import { API_BASE_URL } from "./config.js";
import { state } from "./state.js";
import { attachBtn, body, input, searchInput } from "./dom.js";
import { applyUserEmailIdentity, currentUser, extractEmailFromText, initializeUserIdentity, userName } from "./identity.js";
import { getActivityPreview, getConversationKey, loadConversations, queueConversationSave } from "./conversation-store.js";
import { resetCustomerSession } from "./customer-session.js";
import { clearMessages, formatDate, showToast } from "./ui-utils.js";
import { hideEmptyState, hideLoading, renderActivity, showEmptyState, showLoading } from "./messages.js";
import { renderHistoryList, updateHeaderForCurrentView } from "./shell.js";
import { cancelEdit, clearPendingFiles, finishEdit, updateSendButton } from "./composer.js";
import { clearRatingIdleTimer, handleRatingRequest, scheduleRatingIdle } from "./rating.js";
import { clearLiveAgentEmailGate, handleBotEmailAccepted, handleBotEmailVerified, handleConversationEmailIdentity, isBotEmailVerifiedReply } from "./live-email-gate.js";
import { plainUrl } from "./page-history.js";
import { clearLiveOutcomeNotice, restoreLiveAgentSession, startLiveAgentEscalation, syncLiveChatUi } from "./live-agent.js";
import { bootstrapSharedConversation, checkpointConversation, clearConversationCheckpoint, getDirectLineTransport, hasActiveLiveChat, reconnectDirectLine, restoreConversationCheckpoint, saveDirectLineTransport } from "./session-continuity.js";
import { acquireBotStream, releaseBotStreams } from "./cross-tab.js";
import { getActivityMetadata, getClientMetadata, trackConversationMetadata } from "./client-metadata.js";
import { getPageContext } from "./page-context.js";
import { queueBotAttachments } from "./bot-attachments.js";
import { clearVerification, closeOtpDialog, handleOtpEvent, restoreOtpDialog, syncVerificationLock } from "./otp-dialog.js";

let chatStarted = false;
let webChatInitPromise = null;
let webChatInitialized = false;
let connectionGeneration = 0;
// True once a stored conversation has taken directLine.conversationId, so "New chat"
// knows it needs a fresh Direct Line conversation (and therefore a fresh id).
let directLineConversationClaimed = false;
let replayGuardTimer = null;
let storeGeneration = 0;
// Stop button: the Direct Line id of the last question sent, and the questions the user stopped.
// Bot replies carry replyToId = that question's id, so a reply to a stopped question that still
// arrives (sent before the bot saw the Stop) is not shown.
let lastUserActivityId = "";
const stoppedReplyToIds = new Set();
export const STOPPED_RESPONSE_TEXT = "You stopped this response.";
// Chats left while the bot was answering: key -> { deadline, questionId }.
// Kept over a refresh so the typing indicator can return. No chat content.
const PENDING_REPLIES_KEY = "cw-pending-replies-v1";
const pendingReplies = readPendingReplies();
let conversationLoadId = 0;
// Set while a chat is fetched from its start: messages before the open question are already shown.
let skipUntilQuestion = false;
let skipTimer = null;
// Questions of the current connection that have not reached Direct Line yet.
let unsentQuestions = { ids: new Set(), onEmpty: null };
const SEND_ON_LEAVE_TIMEOUT_MS = 30000;

function readPendingReplies() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(PENDING_REPLIES_KEY) || "[]");
    sessionStorage.removeItem(PENDING_REPLIES_KEY);
    return new Map(saved.filter(([key, value]) => key && value?.deadline > Date.now()));
  } catch {
    return new Map(); // Storage can be disabled.
  }
}

/** Called when the page closes: saves which chats still wait for an answer. */
export function savePendingReplies() {
  rememberPendingReply();
  const waiting = [...pendingReplies].filter(([, value]) => value.deadline > Date.now());
  try {
    if (waiting.length) sessionStorage.setItem(PENDING_REPLIES_KEY, JSON.stringify(waiting));
    else sessionStorage.removeItem(PENDING_REPLIES_KEY);
  } catch { /* Storage can be disabled. */ }
}

function rememberPendingReply() {
  const conv = state.currentConversation;
  if (!conv || !state.isWaitingForResponse) return;
  const key = getConversationKey(conv);
  const deadline = state.responseDeadline;
  const known = pendingReplies.get(key);
  pendingReplies.set(key, {
    deadline,
    // Empty while reconnecting: keep the id saved earlier.
    questionId: lastUserActivityId || (known?.deadline === deadline ? known.questionId : ""),
  });
}

function getPendingReply(conv) {
  const key = getConversationKey(conv);
  const pending = pendingReplies.get(key);
  if (!pending) return null;
  // Answered, stopped, timed out or handed to a live agent.
  if (
    pending.deadline <= Date.now() ||
    conv.messages[conv.messages.length - 1]?.from?.role !== "user" ||
    ["pending", "assigned", "closed"].includes(conv.liveAgent?.status)
  ) {
    pendingReplies.delete(key);
    return null;
  }
  return pending;
}

// Reconnected: allow Stop and typing for the pending question.
function resumePendingReply(conv) {
  const key = getConversationKey(conv);
  const pending = pendingReplies.get(key);
  if (!pending) return;
  pendingReplies.delete(key);
  if (!state.isWaitingForResponse || state.responseDeadline !== pending.deadline) return;
  lastUserActivityId = lastUserActivityId || pending.questionId;
  showLoading({ deadline: pending.deadline });
}

// WebChat labels the user's own message "bot" when it was sent over another connection
// (a second tab, a reopened chat). Only messages from this widget carry cwMessageId.
function isFromUser(activity) {
  return activity?.from?.role === "user" ||
    (!!activity?.channelData?.cwMessageId && !activity.replyToId);
}

function getUnansweredQuestion(conv) {
  const last = conv?.messages?.[conv.messages.length - 1];
  return last?.from?.role === "user" ? last : null;
}

function isBeforeOpenQuestion(activity) {
  if (!skipUntilQuestion) return false;
  const question = getUnansweredQuestion(state.botConversation);
  const ids = [activity?.channelData?.cwMessageId, activity?.channelData?.clientActivityID, activity?.id];
  if (!question || ids.includes(question.id)) {
    skipUntilQuestion = false;
    return false;
  }
  // The old messages arrive together; anything later is new.
  skipTimer = skipTimer || setTimeout(() => { skipUntilQuestion = false; }, 500);
  return true;
}

function isReplyToStoppedQuestion(activity) {
  return activity?.type === "message" &&
    !isFromUser(activity) &&
    !!activity.replyToId &&
    stoppedReplyToIds.has(activity.replyToId);
}

/**
 * The user pressed Stop: ignore any late reply to the question being answered, and record a
 * "You stopped this response." note in the conversation (shown and saved like other messages).
 */
export function recordStoppedResponse() {
  if (lastUserActivityId) stoppedReplyToIds.add(lastUserActivityId);
  const conv = state.botConversation || state.currentConversation;
  if (!conv) return;
  if (conv.messages[conv.messages.length - 1]?.stopped) return;
  const marker = {
    id: `stopped-${crypto.randomUUID()}`,
    type: "message",
    text: STOPPED_RESPONSE_TEXT,
    stopped: true,
    attachments: [],
    from: { id: "bot", name: "Copilot", role: "bot" },
    timestamp: new Date().toISOString(),
  };
  conv.messages.push(marker);
  conv.timestamp = Date.now();
  if (conv === state.currentConversation) renderActivity(marker);
  queueConversationSave(conv, true);
  renderHistoryList(searchInput?.value || "");
}

function isDuplicateMessage(activity) {
  const conv = state.botConversation || state.currentConversation;
  if (!conv || !activity.id) return false;
  return conv.messages.some((m) => m.id === activity.id);
}

function shouldIgnoreBotMessage(activity) {
  if (activity.from?.role === "user") return false;
  return isDuplicateMessage(activity);
}

function beginReplayGuard() {
  state.isReplayingHistory = true;
  clearTimeout(replayGuardTimer);
  replayGuardTimer = setTimeout(() => {
    state.isReplayingHistory = false;
  }, 2000);
}

function trackUnsentQuestions(unsent, action) {
  const id = action.meta?.clientActivityID;
  if (action.type === "DIRECT_LINE/POST_ACTIVITY_PENDING") {
    if (id && action.payload?.activity?.type === "message") unsent.ids.add(id);
    return;
  }
  const sentId = action.type === "DIRECT_LINE/INCOMING_ACTIVITY"
    ? action.payload?.activity?.channelData?.clientActivityID
    : ["DIRECT_LINE/POST_ACTIVITY_FULFILLED", "DIRECT_LINE/POST_ACTIVITY_REJECTED"].includes(action.type) && id;
  if (sentId && unsent.ids.delete(sentId) && !unsent.ids.size) unsent.onEmpty?.();
}

function createStore() {
  const generation = ++storeGeneration;
  const unsent = { ids: new Set(), onEmpty: null };
  unsentQuestions = unsent;
  return window.WebChat.createStore({}, () => (next) => (action) => {
    trackUnsentQuestions(unsent, action);
    if (generation !== storeGeneration) return next(action);
    const isReplay = action.payload?.activity?.channelData?.isReplay;
    if (!isReplay && action.type === "DIRECT_LINE/POST_ACTIVITY" && action.payload?.activity) {
      const activity = action.payload.activity;
      action = { ...action, payload: { ...action.payload, activity: {
        ...activity,
        channelData: {
          ...getActivityMetadata(), ...activity.channelData, ...getClientMetadata(),
          ...(activity.type === "message" ? { pageContext: getPageContext() } : {}),
        },
      } } };
    }
    if (!isReplay && action.type === "DIRECT_LINE/INCOMING_ACTIVITY" &&
        isBeforeOpenQuestion(action.payload?.activity)) return next(action);
    const viewingBot = !state.botConversation || state.botConversation === state.currentConversation;
    if (!isReplay && action.type === "DIRECT_LINE/INCOMING_ACTIVITY" &&
        action.payload?.activity?.type === "event" && !viewingBot) return next(action);
    if (!isReplay && action.type === "DIRECT_LINE/POST_ACTIVITY_FULFILLED" &&
        action.payload?.activity?.type === "message" && action.payload.activity.id) {
      lastUserActivityId = action.payload.activity.id;
    }
    if (!isReplay && action.type === "DIRECT_LINE/INCOMING_ACTIVITY") {
      const incoming = action.payload?.activity;
      if (incoming?.type === "message" && isFromUser(incoming) && incoming.id) {
        lastUserActivityId = incoming.id;
      }
      // A reply to a question the user stopped: not shown, not saved, loading state untouched.
      if (isReplyToStoppedQuestion(incoming)) return next(action);
    }
    if (action.type === "DIRECT_LINE/INCOMING_ACTIVITY") {
      const activity = action.payload?.activity;
      if (
        viewingBot && state.currentConversation &&
        activity?.type === "message" &&
        !isFromUser(activity) &&
        // Replayed messages are not the awaited answer.
        !isReplay && !isDuplicateMessage(activity)
      ) {
        hideLoading();
      }
      if (
        activity?.type === "event" &&
        activity.name === "liveAgent/connectRequest"
      ) {
        hideLoading();
        if (
          !isReplay &&
          !state.isReplayingHistory &&
          !state.liveSession
        ) {
          state.pendingHandoffSummary = String(activity.value?.summary || "").trim();
          void startLiveAgentEscalation({
            needsVerification: activity.value?.needsVerification,
            emailDialog: activity.value?.emailDialog === true,
          });
        }
        return next(action);
      }
    }

    if (!isReplay && action.type === "DIRECT_LINE/POST_ACTIVITY") {
      const activity = action.payload.activity;
      if (activity.type === "event" || activity.channelData?.excludeFromTranscript === true) return next(action);
      const hasText = activity.text && activity.text.trim();
      const attachments = Array.isArray(activity.attachments)
        ? activity.attachments
        : [];
      if (!hasText && attachments.length === 0) return next(action);

      const message = {
        id: activity.channelData?.cwMessageId || activity.channelData?.clientActivityID || activity.id || crypto.randomUUID(),
        type: "message",
        text: activity.text || "",
        // Copies: the stored message is edited later, while WebChat still sends the originals.
        attachments: attachments.map((att) => ({ ...att })),
        from: { id: state.userId, name: userName, role: "user" },
        timestamp: new Date().toISOString(),
      };
      handleNewMessage(message);
      if (message.attachments.length && state.botConversation?.messages.includes(message)) {
        queueBotAttachments(state.botConversation, message);
      }
    }

    if (!isReplay && action.type === "DIRECT_LINE/INCOMING_ACTIVITY") {
      const activity = action.payload.activity;
      const isUserMessage = isFromUser(activity);
      if (
        activity.type === "event" &&
        ["conversation/otpState", "conversation/otpResult"].includes(activity.name)
      ) {
        if (!isReplay) handleOtpEvent(activity, state.directLine?.conversationId);
      } else if (
        activity.type === "event" &&
        activity.name === "conversation/ratingRequest"
      ) {
        handleRatingRequest(activity.value);
      } else if (
        activity.type === "event" &&
        activity.name === "liveAgent/emailAccepted"
      ) {
        // The bot accepted an email that isn't a registered customer for live chat.
        clearVerification();
        handleBotEmailAccepted(activity.value?.email);
      } else if (
        activity.type === "event" &&
        activity.name === "liveAgent/emailVerified"
      ) {
        handleBotEmailVerified(activity.value?.email);
      } else if (
        activity.type === "event" &&
        activity.name === "conversation/emailIdentity"
      ) {
        clearVerification();
        handleConversationEmailIdentity(activity.value);
      } else if (
        activity.type === "event" &&
        activity.name === "liveAgent/outcome"
      ) {
        // This is an outbound-only protocol event.
      } else if (
        activity.type === "message" &&
        activity.channelData?.excludeFromTranscript !== true &&
        activity.from
      ) {
        clearLiveOutcomeNotice();
        handleNewMessage({
          id: activity.channelData?.cwMessageId || activity.channelData?.clientActivityID || activity.id || "bot-" + Date.now(),
          type: "message",
          text: activity.text || "",
          attachments: Array.isArray(activity.attachments)
            ? activity.attachments
            : [],
          from: {
            id: isUserMessage ? state.userId : "bot",
            name: activity.from.name || (isUserMessage ? userName : "Copilot"),
            role: isUserMessage ? "user" : "bot",
          },
          timestamp: activity.timestamp || new Date().toISOString(),
        });
        // Fallback only; the liveAgent/emailVerified event is the primary signal.
        if (!isUserMessage && isBotEmailVerifiedReply(activity.text)) handleBotEmailVerified();
      }
    }

    return next(action);
  });
}

function bindConnectionStatus(dl) {
  if (!dl?.connectionStatus$?.subscribe) return;
  const generation = connectionGeneration;
  dl.connectionStatus$.subscribe((status) => {
    // Ignore the closed connection of a previous chat.
    if (generation !== connectionGeneration) return;
    // 0 Uninitialized, 1 Connecting, 2 Online, 3 ExpiredToken, 4 FailedToConnect, 5 Ended
    if (status === 3 || status === 4) {
      if (state.isWaitingForResponse) hideLoading();
      showToast(
        "Connection to the assistant was lost. Please try sending your message again.",
      );
    } else if (status === 5) {
      if (state.isWaitingForResponse) hideLoading();
    }
  });
}

export function ensureWebChatInitialized() {
  if (webChatInitialized) return Promise.resolve();
  if (webChatInitPromise) return webChatInitPromise;
  const generation = connectionGeneration;
  if (state.botConversation?.conversationId || state.currentConversation?.conversationId) {
    state.isReconnectingConversation = true;
    updateSendButton();
  }
  const assertCurrentConnection = () => {
    if (generation !== connectionGeneration) throw new Error("Conversation selection changed while reconnecting");
  };

  webChatInitPromise = Promise.resolve()
    .then(async () => {
      if (webChatInitialized) return;
      await initializeUserIdentity();
      await bootstrapSharedConversation();
      await restoreConversationCheckpoint();
      assertCurrentConnection();
      if (!window.WebChat) {
        throw new Error("BotFramework WebChat is not loaded.");
      }

      if (state.directLine) {
        // Re-initialising after resetDirectLineConversation(): render into a fresh host
        // node so the previous WebChat React tree is detached rather than re-rendered.
        const freshHost = state.webchatDiv.cloneNode(false);
        state.webchatDiv.replaceWith(freshHost);
        state.webchatDiv = freshHost;
      }
      state.webchatDiv.innerHTML = "";
      const selectedId = state.botConversation?.conversationId || state.currentConversation?.conversationId;
      let resumedTransport = selectedId ? getDirectLineTransport(selectedId) : null;
      let tokenResponse;
      if (selectedId) {
        // A saved chat always resumes its original Direct Line ID. Missing or
        // expired browser tokens are recovered by the authenticated API broker.
        if (resumedTransport?.conversationId !== selectedId) resumedTransport = null;
        resumedTransport = await reconnectDirectLine(resumedTransport || { conversationId: selectedId, threadId: selectedId });
        tokenResponse = resumedTransport;
        assertCurrentConnection();
      }
      if (!tokenResponse) tokenResponse = await fetch(
        `${API_BASE_URL}/api/chat/directline/token`,
        {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        },
      ).then(async (response) => {
        let responseBody = null;
        try {
          responseBody = await response.json();
        } catch {
          // Keep the status-based error when the response is not valid JSON.
        }

        const apiErrorMessage =
          (typeof responseBody?.message === "string" &&
            responseBody.message) ||
          (typeof responseBody?.error === "string" && responseBody.error) ||
          (typeof responseBody?.error?.message === "string" &&
            responseBody.error.message);
        if (!response.ok || !responseBody?.token) {
          throw new Error(
            apiErrorMessage ||
              (response.ok
                ? "Direct Line token response did not contain a token."
                : `Direct Line token request failed (${response.status}).`),
          );
        }
        return responseBody;
      });
      assertCurrentConnection();
      const logicalThreadId = state.botConversation?.conversationId || state.currentConversation?.conversationId;
      const streamId = resumedTransport?.conversationId || tokenResponse.conversationId;
      // The chat was left before its first message came back, so there is no watermark. A stream
      // would only deliver new messages; polling also returns the reply sent in the meantime.
      const conv = state.botConversation || state.currentConversation;
      const fetchMissedReply = !!resumedTransport && !resumedTransport.watermark && !!getUnansweredQuestion(conv);
      skipUntilQuestion = fetchMissedReply && conv.messages.length > 1;
      const usePolling = fetchMissedReply || state.sharedThreads.has(logicalThreadId) || !await acquireBotStream(streamId);
      assertCurrentConnection();
      state.directLine = window.WebChat.createDirectLine({
        token: tokenResponse.token,
        webSocket: !usePolling,
        ...(resumedTransport ? {
          conversationId: resumedTransport.conversationId,
          watermark: resumedTransport.watermark,
          ...(usePolling ? {} : { streamUrl: tokenResponse.streamUrl }),
        } : {}),
      });
      if (resumedTransport) directLineConversationClaimed = true;
      // directLine = window.WebChat.createDirectLine({ domain: "http://localhost:56150/v3/directline",});
      state.store = createStore();
      window.WebChat.renderWebChat(
        { directLine: state.directLine, store: state.store, username: userName },
        state.webchatDiv,
      );
      bindConnectionStatus(state.directLine);
      state.directLine.connectionStatus$?.subscribe((status) => {
        if (status === 2) {
          if (!usePolling) void acquireBotStream(state.directLine.conversationId);
          saveDirectLineTransport();
          void checkpointConversation();
        }
      });
      webChatInitialized = true;
    })
    .catch((error) => {
      if (generation === connectionGeneration) webChatInitPromise = null;
      console.error(error);
      throw error;
    })
    .finally(() => {
      if (generation === connectionGeneration) {
        state.isReconnectingConversation = false;
        updateSendButton();
      }
    });

  return webChatInitPromise;
}

// Ends the current Direct Line conversation so the next ensureWebChatInitialized()
// starts a new one with a new conversationId and a freshly requested token.
function resetDirectLineConversation() {
  ++connectionGeneration;
  state.isReconnectingConversation = false;
  releaseBotStreams();
  ++storeGeneration;
  const previous = state.directLine;
  webChatInitialized = false;
  webChatInitPromise = null;
  directLineConversationClaimed = false;
  lastUserActivityId = "";
  skipUntilQuestion = false;
  clearTimeout(skipTimer);
  skipTimer = null;
  state.store = null;
  const end = () => {
    try {
      previous?.end?.();
    } catch (error) {
      console.warn("Unable to end previous Direct Line conversation", error);
    }
  };
  // Ending the connection cancels a question that is still being sent, so let it go out first.
  if (unsentQuestions.ids.size) {
    const timer = setTimeout(end, SEND_ON_LEAVE_TIMEOUT_MS);
    unsentQuestions.onEmpty = () => {
      clearTimeout(timer);
      setTimeout(end);
    };
  } else {
    end();
  }
}

// Resolves with directLine.conversationId. It is only populated once the connection
// reaches Online (connectionStatus$ === 2), so wait for that when it isn't set yet.
export function waitForDirectLineConversationId(timeoutMs = 20000) {
  const dl = state.directLine;
  if (dl?.conversationId) return Promise.resolve(dl.conversationId);
  if (!dl?.connectionStatus$?.subscribe) return Promise.resolve("");

  return new Promise((resolve) => {
    let subscription = null;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // subscribe() can emit synchronously, before `subscription` is assigned.
      Promise.resolve().then(() => subscription?.unsubscribe?.());
      resolve(value || "");
    };
    const timer = setTimeout(() => finish(dl.conversationId), timeoutMs);
    subscription = dl.connectionStatus$.subscribe((status) => {
      if (status === 2 && dl.conversationId) finish(dl.conversationId);
      else if (status === 4 || status === 5) finish(dl.conversationId);
    });
  });
}

// WebChat only posts activities while its store is connected: a WEB_CHAT/SEND_MESSAGE
// dispatched earlier still renders locally (our middleware sees POST_ACTIVITY) but is
// silently dropped and never reaches the bot. Resolves true once the store can send.
const WEBCHAT_READY_STATUSES = new Set(["connected", "reconnected"]);
export function waitForWebChatReady(timeoutMs = 20000) {
  const store = state.store;
  if (!store?.getState || !store?.subscribe) return Promise.resolve(false);
  const status = () => store.getState()?.connectivityStatus;
  // Older WebChat builds without connectivityStatus: fall back to the Direct Line status.
  if (status() === undefined) {
    return waitForDirectLineConversationId(timeoutMs).then((id) => !!id);
  }
  if (WEBCHAT_READY_STATUSES.has(status())) return Promise.resolve(true);

  return new Promise((resolve) => {
    let unsubscribe = null;
    let settled = false;
    const finish = (ready) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe?.();
      resolve(ready);
    };
    const timer = setTimeout(() => finish(WEBCHAT_READY_STATUSES.has(status())), timeoutMs);
    unsubscribe = store.subscribe(() => {
      if (state.store !== store) finish(false);
      else if (WEBCHAT_READY_STATUSES.has(status())) finish(true);
    });
  });
}

// The only place a conversation record is created. It runs when currentConversation is
// null, which only happens on first load or after startNewConversation().
export function createCurrentConversation(preview, source = state.nextConversationSource) {
  const conversationId = state.directLine?.conversationId || "";
  const conv = {
    id: conversationId || `pending-${Date.now()}`,
    conversationId,
    title: preview.slice(0, 50),
    preview,
    timestamp: Date.now(),
    messages: [],
    pageUrl: plainUrl(),
    userIp: state.userPublicIp || "",
    ...getClientMetadata(),
    userId: state.userId,
    userGuid: currentUser.guid || "",
    email: state.currentUserEmail || "",
    source: normalizeConversationSource(source),
    feedback: {},
    liveAgent: { status: "none" },
  };
  state.nextConversationSource = FLOATING_WIDGET_SOURCE;

  trackConversationMetadata(conv);

  if (!conversationId) {
    conv.conversationIdPending = waitForDirectLineConversationId().then(
      (id) => {
        if (id && !conv.conversationId) {
          conv.conversationId = id;
          conv.id = id;
        }
        delete conv.conversationIdPending;
        return conv.conversationId;
      },
    );
  }

  directLineConversationClaimed = true;
  state.currentConversation = conv;
  state.botConversation = conv;
  state.conversations.unshift(conv);
  return conv;
}

function handleNewMessage(activity) {
  // WebChat can post an activity after the user has selected another view.
  // Its messages always belong to the thread attached to this bot connection.
  let conv = state.botConversation || state.currentConversation;
  if (conv && activity.id && conv.messages.some((message) => message.id === activity.id)) return;
  if (activity.from.role !== "user") {
    if (!conv || shouldIgnoreBotMessage(activity)) return;
  }

  if (activity.from.role === "user") {
    // This Direct Line conversation now carries user traffic; "New chat" must not reuse it.
    directLineConversationClaimed = true;
    const capturedEmail = extractEmailFromText(activity.text);
    if (capturedEmail) {
      // A different email than the bot accepted must not inherit that acceptance;
      // it stays cleared until the bot confirms the new one.
      if (
        state.acceptedNewCustomerConversationId &&
        capturedEmail !== state.acceptedNewCustomerEmail
      ) {
        state.acceptedNewCustomerConversationId = "";
        state.acceptedNewCustomerEmail = "";
      }
      applyUserEmailIdentity(capturedEmail, {
        persist: true,
        reloadHistory: true,
      });
    }
  }

  if (!conv) {
    conv = createCurrentConversation(getActivityPreview(activity));
  }

  if (activity.from.role === "user") state.botConversation = conv;
  conv.messages.push(activity);
  conv.timestamp = Date.now();
  if (activity.from.role === "user") {
    conv.email = state.currentUserEmail || conv.email || "";
  } else if (!conv.previewSet) {
    conv.preview = getActivityPreview(activity);
    conv.previewSet = true;
  }
  if (conv !== state.currentConversation) {
    queueConversationSave(conv, true);
    renderHistoryList(searchInput?.value || "");
    return;
  }
  updateHeaderForCurrentView();

  if (
    state.currentConversation.messages.length === 1 &&
    !body.querySelector(".cw-date-sep")
  ) {
    const dateSep = document.createElement("div");
    dateSep.className = "cw-date-sep";
    dateSep.innerHTML = "<span>Today</span>";
    hideEmptyState();
    body.insertBefore(dateSep, body.firstChild);
  }

  chatStarted = true;
  renderActivity(activity);

  if (activity.from.role === "user") {
    showLoading();
    state.lastUserMsgEl = body.querySelector(".cw-user-msg:last-of-type");
    clearRatingIdleTimer();
  } else {
    hideLoading();
    clearLiveOutcomeNotice();
    scheduleRatingIdle();
  }

  queueConversationSave(state.currentConversation, true);
  renderHistoryList(searchInput?.value || "");
}

export async function loadConversation(conv, { connectBot = false } = {}) {
  const loadId = ++conversationLoadId;
  closeOtpDialog();
  rememberPendingReply();
  if (state.botConversation && getConversationKey(conv) === getConversationKey(state.botConversation)) conv = state.botConversation;
  clearRatingIdleTimer();
  if (conv !== state.currentConversation) {
    clearLiveAgentEmailGate();
    state.pendingHandoffSummary = "";
  }
  if (state.liveSession) {
    if (
      getConversationKey(conv) ===
      getConversationKey(state.liveSession.conversation)
    ) {
      // Same conversation (possibly a reloaded copy): keep the live object and session.
      conv = state.liveSession.conversation;
      state.liveConversation = conv;
    }
  }
  hideLoading();
  if (state.currentConversation && getConversationKey(conv) !== getConversationKey(state.currentConversation)) cancelEdit();
  conv.requiresExistingItem = true;
  state.currentConversation = conv;
  if (getConversationKey(conv) === getConversationKey(state.liveConversation)) state.liveUnreadCount = 0;
  chatStarted = conv.messages.length > 0;
  clearMessages();
  updateHeaderForCurrentView();

  // Restore live agent session if this conversation has an active live chat
  const liveStatus = conv.liveAgent?.status;

  if (conv.messages.length) {
    const dateSep = document.createElement("div");
    dateSep.className = "cw-date-sep";
    dateSep.innerHTML = `<span>${formatDate(conv.timestamp)}</span>`;
    body.appendChild(dateSep);
    conv.messages.forEach((activity) => renderActivity(activity));
  } else {
    showEmptyState();
  }
  syncLiveChatUi();
  syncVerificationLock();
  const pendingReply = connectBot ? getPendingReply(conv) : null;
  if (pendingReply) {
    showLoading({ deadline: pendingReply.deadline });
    // Keep typing possible while the chat reconnects.
    if (input) input.disabled = false;
    if (attachBtn) attachBtn.disabled = false;
    state.lastUserMsgEl = body.querySelector(".cw-user-msg:last-of-type");
  }

  beginReplayGuard();
  if ((liveStatus === "pending" || liveStatus === "assigned") && !state.liveSession) {
    await restoreLiveAgentSession(conv);
  }
  // SignalR restoration is independent of the bot's Direct Line token lifetime.
  if (connectBot && liveStatus !== "pending" && liveStatus !== "assigned") {
    try {
      await prepareBotConversation();
    } catch (error) {
      // Ignore errors if another chat was opened meanwhile.
      if (state.currentConversation === conv && loadId === conversationLoadId) {
        if (pendingReply) hideLoading();
        showToast("Could not reconnect to this saved chat. Please try again.");
      }
    }
  }
  if (state.currentConversation !== conv) return;
  void checkpointConversation();

  setTimeout(() => {
    if (!state.store || state.currentConversation !== conv || state.directLine?.conversationId !== conv.conversationId) return;
    conv.messages.forEach((activity) => {
      state.store.dispatch({
        type: "DIRECT_LINE/INCOMING_ACTIVITY",
        payload: {
          activity: { ...activity, channelData: { isReplay: true } },
        },
      });
    });
  }, 300);

  renderHistoryList(searchInput?.value || "");
}

export function startNewConversation() {
  ++conversationLoadId;
  closeOtpDialog();
  rememberPendingReply();
  if (state.liveSession) state.liveConversation = state.liveSession.conversation;
  clearRatingIdleTimer();
  clearLiveAgentEmailGate();
  state.pendingHandoffSummary = "";
  clearConversationCheckpoint();
  hideLoading();
  // The one deliberate reset: the next message creates a new conversation (and a new
  // SharePoint item). It gets a fresh Direct Line conversation so its id is new too.
  state.currentConversation = null;
  state.botConversation = null;
  state.nextConversationSource = FLOATING_WIDGET_SOURCE;
  if (directLineConversationClaimed || webChatInitPromise) resetDirectLineConversation();
  resetCustomerSession();
  chatStarted = false;
  updateHeaderForCurrentView();
  showEmptyState();
  syncLiveChatUi();
  syncVerificationLock();
  void checkpointConversation();
  void ensureWebChatInitialized().catch(() => {});
  renderHistoryList(searchInput?.value || "");
  finishEdit();
  if (input) {
    input.value = "";
    input.focus();
  }
  clearPendingFiles();
  updateSendButton();
}

export async function prepareBotConversation() {
  const conv = state.currentConversation;
  if (conv?.conversationId && (conv.conversationId !== state.botConversation?.conversationId ||
      (state.directLine?.conversationId && state.directLine.conversationId !== conv.conversationId))) {
    saveDirectLineTransport();
    resetDirectLineConversation();
    state.botConversation = conv;
  }
  await ensureWebChatInitialized();
  if (conv && state.currentConversation !== conv) return false;
  if (conv?.conversationId && await waitForDirectLineConversationId() !== conv.conversationId) {
    throw new Error("The bot connection does not match the selected conversation");
  }
  if (!await waitForWebChatReady()) throw new Error("The bot connection is not ready yet");
  if (conv && state.currentConversation !== conv) return false;
  saveDirectLineTransport();
  if (conv) {
    resumePendingReply(conv);
    await restoreOtpDialog(conv);
  }
  return true;
}

let sessionRestorePromise;
export function restoreSession() {
  if (sessionRestorePromise) return sessionRestorePromise;
  sessionRestorePromise = (async () => {
    await initializeUserIdentity();
    await bootstrapSharedConversation();
    await restoreConversationCheckpoint();
    // No saved chat to resume: start the bot connection now, alongside the history
    // request, instead of after it. It is the same call the empty-state branch below
    // makes once history has loaded, so it only runs earlier.
    if (!state.currentConversation && !chatStarted) {
      void ensureWebChatInitialized().catch(() => {});
    }
    // History must still load if reconnecting an old bot/live transport fails.
    const historyLoad = loadConversations();
    if (state.liveConversation && hasActiveLiveChat() && !state.liveSession) {
      await restoreLiveAgentSession(state.liveConversation);
    }
    if (state.currentConversation && !chatStarted) {
      await loadConversation(state.currentConversation, { connectBot: true });
    }
    await historyLoad;
    renderHistoryList();
    if (state.currentConversation || chatStarted) return;
    const lastLiveStatus = state.conversations[0]?.liveAgent?.status;
    if (!state.liveConversation && (lastLiveStatus === "pending" || lastLiveStatus === "assigned")) {
      await loadConversation(state.conversations[0]);
    } else {
      updateHeaderForCurrentView();
      showEmptyState();
      await ensureWebChatInitialized();
    }
  })().catch(() => {
    sessionRestorePromise = null;
    // Saved transcripts remain readable even when their old connection has expired.
    // Sending a message still reports connection failures through the composer.
  });
  return sessionRestorePromise;
}
