// Widget entry point. Wires the modules together and runs the startup sequence in the
// same order as the original single-file widget (icons, public-IP lookup, marked, composer,
// listeners, branding refresh, history load, idle Direct Line init).
import { hydrateIcons } from "./icons.js";
import { KB_SITE_SEARCH_SOURCE, normalizeConversationSource } from "./conversation-persistence.mjs";
import { state } from "./state.js";
import { attachBtn, endLiveBtn, expandBtn, fab, fileInput, header, input, newChatBtn, quickReplyBtns, recentNewChatBtn, searchInput, sendBtn, sidebarBackdrop, sidebarNewChatBtn, sidebarToggleBtn, widget } from "./dom.js";
import { applyCachedBranding, branding, refreshBranding } from "./branding-ui.js";
import { blockedByOffline, showToast } from "./ui-utils.js";
import { closeSidebar, closeWidget, onDragEnd, onDragMove, openSidebar, openWidget, renderHistoryList, toggleExpand, toggleSidebar, toggleWidget, updateSidebarToggleState } from "./shell.js";
import { ensureWebChatInitialized, restoreSession, savePendingReplies, startNewConversation } from "./directline.js";
import { addPendingFiles, cancelEdit, canStopGeneration, handleAttachClick, handleSend, initComposerInput, stopGeneration, updateSendButton } from "./composer.js";
import { endLiveChatByUser, syncSharedLiveState } from "./live-agent.js";
import { bootstrapSharedConversation, checkpointConversation, isViewingLiveChat, readWidgetView, saveDirectLineTransport, saveWidgetView } from "./session-continuity.js";
import { installProductNavigation, isProductContentFrame } from "./product-navigation.js";
import { recordPage } from "./page-history.js";
import { initializeUserIdentity } from "./identity.js";
import { hideEmptyState, hideLoading, renderActivity, showLoading } from "./messages.js";
import { collectClientMetadata } from "./client-metadata.js";
import { queueConversationSave } from "./conversation-store.js";
import { canUseRemotePersistence } from "./config.js";

function main() {
  if (isProductContentFrame()) {
    for (const element of [widget, fab, state.webchatDiv]) {
      if (element) element.style.display = "none";
    }
    window.CopilotWidget = window.parent.CopilotWidget;
    return;
  }

  recordPage();

  if (!widget || !fab || !header || !state.webchatDiv) return;

  // Maximized view: hides the sidebar. Added here because several pages carry their own copy of
  // the markup. The header button brings the sidebar back.
  const sidebarHideBtn = document.createElement("button");
  sidebarHideBtn.type = "button";
  sidebarHideBtn.className = "cw-sidebar-hide-btn";
  sidebarHideBtn.title = "Hide sidebar";
  sidebarHideBtn.setAttribute("aria-label", "Hide sidebar");
  sidebarHideBtn.innerHTML = '<span class="cw-fluent-icon cw-icon-panel-open" aria-hidden="true"></span>';
  widget.querySelector(".cw-sidebar-brand")?.appendChild(sidebarHideBtn);

  // Fill in every static icon span (expand, collapse, close, search, add,
  // panel-open/closed, sparkle, attach, send)
  hydrateIcons(document);
  void collectClientMetadata((conv) => {
    void checkpointConversation();
    if (conv.messages?.length && (!canUseRemotePersistence || conv.email || state.currentUserEmail)) {
      queueConversationSave(conv, true);
    }
  });
  if (window.marked) {
    marked.setOptions({ breaks: true, gfm: true });
  }

  initComposerInput();

  fab.addEventListener("click", toggleWidget);
  expandBtn?.addEventListener("click", toggleExpand);
  endLiveBtn?.addEventListener("click", endLiveChatByUser);
  sidebarToggleBtn?.addEventListener("click", () => {
    toggleSidebar();
    if (state.isExpanded) sidebarHideBtn.focus();
  });
  sidebarHideBtn.addEventListener("click", () => {
    closeSidebar();
    sidebarToggleBtn?.focus();
  });
  sidebarBackdrop?.addEventListener("click", closeSidebar);
  // Only a click on the button can stop an answer (it shows Stop while the bot is answering);
  // Enter and quick replies always go through handleSend.
  sendBtn?.addEventListener("click", (event) => (canStopGeneration() ? stopGeneration() : handleSend(event)));
  attachBtn?.addEventListener("click", handleAttachClick);
  fileInput?.addEventListener("change", () => {
    if (fileInput.files?.length) addPendingFiles(fileInput.files);
  });
  newChatBtn?.addEventListener("click", () => closeWidget());
  const startNewChatFromSidebar = async () => {
    await restoreSession();
    startNewConversation();

    if (state.isExpanded) {
      openSidebar();
    } else {
      closeSidebar();
    }
  };
  sidebarNewChatBtn?.addEventListener("click", startNewChatFromSidebar);
  recentNewChatBtn?.addEventListener("click", startNewChatFromSidebar);

  searchInput?.addEventListener("input", () =>
    renderHistoryList(searchInput.value),
  );
  quickReplyBtns.forEach((btn) => {
    btn.addEventListener("click", async () => {
      const chip = btn.dataset.chip;

      // if (chip === "raise-ticket") {
      //   try {
      //     await ensureWebChatInitialized();
      //   } catch {
      //     showToast("Chat is still loading. Please try again.");
      //     return;
      //   }
      //   if (!input) return;
      //   input.value = "How to raise a ticket";
      //   updateSendButton();
      //   handleSend();
      //   return;
      // }

      // if (chip === "show-tickets") {
      //   if (!input) return;
      //   try {
      //     await ensureWebChatInitialized();
      //   } catch {
      //     showToast("Chat is still loading. Please try again.");
      //     return;
      //   }
      //   input.value = "Show my tickets";
      //   updateSendButton();
      //   handleSend();
      //   return;
      // }

      // fallback for any other quick-reply button using data-question
      const question = btn.dataset.question || btn.textContent || "";
      if (!input || !question.trim()) return;
      try {
        await ensureWebChatInitialized();
      } catch {
        showToast("Chat is still loading. Please try again.");
        return;
      }
      cancelEdit();
      input.value = question.trim();
      updateSendButton();
      handleSend();
    });
  });

  input?.addEventListener("input", updateSendButton);
  input?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  });

  document.addEventListener("mousemove", (e) =>
    onDragMove(e.clientX, e.clientY),
  );
  document.addEventListener("mouseup", onDragEnd);
  document.addEventListener(
    "touchmove",
    (e) => {
      if (!state.isDragging) return;
      const touch = e.touches[0];
      onDragMove(touch.clientX, touch.clientY);
    },
    { passive: true },
  );
  document.addEventListener("touchend", onDragEnd);

  // Logos must not be draggable; images in the chat still are.
  document.addEventListener("dragstart", (e) => {
    if (e.target.matches?.(".cw-brand-logo, .cw-sidebar-brand-logo, .cw-header-logo, .cw-fab-logo")) e.preventDefault();
  });

  // Navigation/refresh only disconnects the browser; it must never end live chat.
  window.addEventListener("pagehide", () => {
    saveWidgetView();
    saveDirectLineTransport();
    savePendingReplies();
    branding.cleanup({ revive: true });
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") void checkpointConversation();
  });
  installProductNavigation(() => state.isOpen || !!state.currentConversation || !!state.liveConversation || !!state.liveSession);
  setInterval(() => {
    saveDirectLineTransport();
    void checkpointConversation();
  }, 15000);
  window.addEventListener("cw:shared-update", ({ detail }) => {
    if (detail.messages.length) {
      hideEmptyState();
      detail.messages.forEach(renderActivity);
      const last = detail.messages[detail.messages.length - 1];
      if (last.from?.role === "user" && !isViewingLiveChat()) showLoading();
      else hideLoading();
    }
    syncSharedLiveState();
    renderHistoryList(searchInput?.value || "");
    updateSendButton();
  });

  // Connection lost while waiting: stop the typing indicator and tell the user.
  window.addEventListener("offline", () => {
    if (!state.isWaitingForResponse) return;
    hideLoading();
    blockedByOffline();
  });

  window.addEventListener("resize", () => {
    if (state.isExpanded || !widget.style.left) return;
    const left = parseInt(widget.style.left, 10) || 0;
    const top = parseInt(widget.style.top, 10) || 0;
    const maxLeft = window.innerWidth - widget.offsetWidth;
    const maxTop = window.innerHeight - widget.offsetHeight;
    widget.style.left = Math.max(0, Math.min(left, maxLeft)) + "px";
    widget.style.top = Math.max(0, Math.min(top, maxTop)) + "px";
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!state.isExpanded && state.isSidebarOpen) closeSidebar();
      else if (state.isOpen && !cancelEdit({ focus: true })) closeWidget();
    }
  });

  //updateSendButton();
  //updateSidebarToggleState();
  //restoreSession();
  //})();

  updateSendButton();
  updateSidebarToggleState();
  renderHistoryList(searchInput?.value || "");
  applyCachedBranding();
  void refreshBranding({ force: true });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void refreshBranding();
  });
  window.addEventListener("focus", () => void refreshBranding());
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) {
      recordPage(); // Back/Forward can show a page again without loading it.
      branding.cleanup({ revive: true });
      void refreshBranding({ force: true });
    }
  });
  void (async () => {
    await initializeUserIdentity();
    await bootstrapSharedConversation();
    const savedView = readWidgetView();
    if (savedView.isExpanded && !state.isExpanded) toggleExpand();
    if (savedView.isOpen && !state.isOpen) openWidget();
    await restoreSession();
  })();
  // Public API lets an external page control the widget.
  window.CopilotWidget = {
    open() {
      openWidget();
    },
    close() {
      closeWidget();
    },
    isOpen() {
      return state.isOpen;
    },
    ask(question, source = KB_SITE_SEARCH_SOURCE) {
      if (!question || !question.trim()) return;
      openWidget();
      if (!state.isExpanded) closeSidebar();
      setTimeout(() => {
        cancelEdit();
        input.value = question;
        updateSendButton();
        handleSend(normalizeConversationSource(source));
      }, 320);
    },
  };
}

main();
