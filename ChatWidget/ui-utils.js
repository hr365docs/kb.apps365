// UI helpers: formatting, markdown, scrolling, toast, attachment cards.
import { state } from "./state.js";
import { body, bodyScroll, widget } from "./dom.js";

export function formatDate(ts, { timeForToday = false } = {}) {
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getDate() === now.getDate() &&
    d.getMonth() === now.getMonth() &&
    d.getFullYear() === now.getFullYear();
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (sameDay) return timeForToday ? `Today, ${time}` : "Today";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (
    d.getDate() === yesterday.getDate() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getFullYear() === yesterday.getFullYear()
  ) {
    return `Yesterday, ${time}`;
  }
  const dateOptions = { month: "short", day: "numeric" };
  if (d.getFullYear() !== now.getFullYear()) dateOptions.year = "numeric";
  return `${d.toLocaleDateString(undefined, dateOptions)}, ${time}`;
}

export function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str;
  return div.innerHTML;
}

export function renderMarkdown(text, { escapeRawHtml = false } = {}) {
  if (!text) return "";
  if (window.marked) {
    const renderer = new marked.Renderer();
    if (escapeRawHtml) {
      renderer.html = function (tokenOrHtml, legacyBlock) {
        const token =
          tokenOrHtml && typeof tokenOrHtml === "object" ? tokenOrHtml : null;
        const raw = token ? token.text ?? token.raw ?? "" : tokenOrHtml ?? "";
        const block = token ? token.block : legacyBlock;
        const escaped = escapeHtml(String(raw));
        return block ? `<p>${escaped.replace(/\n/g, "<br>")}</p>` : escaped;
      };
    }
    renderer.link = function (tokenOrHref, legacyTitle, legacyText) {
      const token =
        tokenOrHref && typeof tokenOrHref === "object" ? tokenOrHref : null;
      const href = token ? token.href : tokenOrHref;
      const title = token ? token.title : legacyTitle;
      const linkText = token
        ? escapeRawHtml && token.tokens
          ? this.parser.parseInline(token.tokens)
          : token.text ?? this.parser.parseInline(token.tokens || [])
        : legacyText;
      let safeHref = "#";
      try {
        const parsedHref = new URL(href || "", window.location.href);
        if (["http:", "https:", "mailto:", "tel:"].includes(parsedHref.protocol)) {
          safeHref = escapeHtml(href || "");
        }
      } catch {
        // Keep malformed or unsafe destinations inert.
      }
      const safeTitle = title ? ` title="${escapeHtml(title)}"` : "";
      return `<a href="${safeHref}"${safeTitle} target="_blank" rel="noopener">${linkText}</a>`;
    };
    return marked.parse(text, { renderer });
  }
  return escapeHtml(text)
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/\n/g, "<br>");
}

export function scrollToBottom() {
  if (!bodyScroll) return;
  requestAnimationFrame(() => {
    bodyScroll.scrollTop = bodyScroll.scrollHeight;
  });
}
export function scrollToMessageStart(msgEl) {
  if (!bodyScroll || !msgEl) return;
  requestAnimationFrame(() => {
    const containerTop = bodyScroll.getBoundingClientRect().top;
    const msgTop = msgEl.getBoundingClientRect().top;
    const offset = msgTop - containerTop;
    bodyScroll.scrollTop += offset - 10;
  });
}

export function clearMessages() {
  body.innerHTML = "";
  state.renderedMessageIds.clear();
}

export function showToast(message) {
  const existing = widget.querySelector(".cw-toast");
  existing?.remove();

  const toast = document.createElement("div");
  toast.className = "cw-toast";
  toast.textContent = message;
  widget.appendChild(toast);

  requestAnimationFrame(() => toast.classList.add("is-visible"));
  setTimeout(() => {
    toast.classList.remove("is-visible");
    setTimeout(() => toast.remove(), 250);
  }, 3200);
}

// Returns true and shows a message when offline. Only an explicit false blocks sending.
export function blockedByOffline() {
  if (navigator.onLine !== false) return false;
  showToast("No internet connection. Please check your network and try again.");
  return true;
}

export function formatFileSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function isImageAttachment(att) {
  return (att.contentType || "").startsWith("image/");
}

// Re-encodes an image, e.g. as "image/png" or "image/jpeg".
export async function convertImage(blob, type, quality) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const context = canvas.getContext("2d");
    if (type === "image/jpeg") {
      context.fillStyle = "#fff"; // JPEG has no transparency
      context.fillRect(0, 0, canvas.width, canvas.height);
    }
    context.drawImage(img, 0, 0);
    const converted = await new Promise((resolve) => canvas.toBlob(resolve, type, quality));
    if (!converted) throw new Error("Could not convert the image");
    return converted;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function renderChatAttachmentCard(att) {
  const name = att.name || "Attachment";
  const url = att.contentUrl || att.thumbnailUrl || "";
  const ext = getFileExtension(name);

  // Live-chat image stored by the API: rendered as a placeholder that
  // hydrateLiveAttachments() fills in (a local blob URL is used when known).
  if (att.liveAttachmentId && isImageAttachment(att)) {
    const localUrl = url.startsWith("blob:") ? url : "";
    return `
        <a class="cw-user-attach-card cw-live-attach${localUrl ? "" : " is-loading"}" ${localUrl ? `href="${escapeHtml(localUrl)}"` : ""} target="_blank" rel="noopener" title="${escapeHtml(name)}">
          <img ${localUrl ? `src="${escapeHtml(localUrl)}"` : ""} data-live-attachment-id="${escapeHtml(att.liveAttachmentId)}" alt="${escapeHtml(name)}" />
          <span class="cw-live-attach-fallback">${escapeHtml(name)}</span>
        </a>
      `;
  }

  if (isImageAttachment(att) && url) {
    return `
        <div class="cw-user-attach-card">
          <img src="${escapeHtml(url)}" alt="${escapeHtml(name)}" loading="lazy" />
        </div>
      `;
  }

  // Document sent to the bot and stored by the API; hydrateLiveAttachments() binds the click.
  if (String(att.liveAttachmentId || "").startsWith("bot-")) {
    return `
        <button type="button" class="cw-user-attach-card cw-user-attach-card--file cw-bot-file" data-bot-file-id="${escapeHtml(att.liveAttachmentId)}" data-bot-file-name="${escapeHtml(name)}" title="Download ${escapeHtml(name)}">
          <span class="cw-user-attach-ext">${escapeHtml(ext)}</span>
          <span class="cw-user-attach-filename">${escapeHtml(name)}</span>
        </button>
      `;
  }

  return `
      <div class="cw-user-attach-card cw-user-attach-card--file">
        <span class="cw-user-attach-ext">${escapeHtml(ext)}</span>
        <span class="cw-user-attach-filename">${escapeHtml(name)}</span>
      </div>
    `;
}

export function getFileExtension(name) {
  const parts = (name || "").split(".");
  return parts.length > 1 ? parts.pop().toUpperCase() : "FILE";
}

export function fluentIconHtml(name) {
  return `<span class="cw-fluent-icon cw-icon-${name}" aria-hidden="true"></span>`;
}
