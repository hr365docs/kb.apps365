// Assistant branding (name/logo) loaded through the Node API and applied to the widget DOM.
import { BRANDING_NO_SESSION, createBrandingController } from "./branding.mjs";
import { API_BASE_URL, BRANDING_REFRESH_COOLDOWN_MS, DEFAULT_BRAND_LOGO_URL, canUseRemotePersistence } from "./config.js";
import { state } from "./state.js";
import { body, sidebarBrandTitle } from "./dom.js";
import { userName } from "./identity.js";
import { getHistoryConversationId } from "./conversation-store.js";
import { decodeJwtExpiry, readStoredCustomerSession } from "./customer-session.js";
import { updateHeaderForCurrentView } from "./shell.js";

let currentBrandLogoUrl = DEFAULT_BRAND_LOGO_URL;

// Branding settings/logo are read through the Node API from HR365CASettings.
let brandingWaitingForSession = false;

function getExistingCustomerSessionToken() {
  const valid = (token) =>
    Boolean(token) && decodeJwtExpiry(token) > Date.now() + 60_000;
  if (valid(state.customerSessionToken)) return state.customerSessionToken;
  const conversationId = getHistoryConversationId();
  return conversationId ? readStoredCustomerSession(conversationId) : "";
}

async function brandingApiRequest(path, options = {}) {
  if (!canUseRemotePersistence) {
    throw new Error("Remote branding is disabled in local development");
  }
  const token = getExistingCustomerSessionToken();
  const headers = new Headers(options.headers || {});
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (!headers.has("Accept")) headers.set("Accept", "application/json");
  const response = await fetch(`${API_BASE_URL}${path}`, {
    ...options,
    method: (options.method || "GET").toUpperCase(),
    headers,
  });
  // No session yet: the settings are tried anonymously at load. If the API insists on
  // a session, wait quietly and refresh as soon as one exists.
  if (!token) {
    brandingWaitingForSession = true;
    if (response.status === 401 || response.status === 403) {
      const error = new Error("No customer session yet");
      error.code = BRANDING_NO_SESSION;
      throw error;
    }
  }
  return response;
}

// Last branding read from HR365CASettings, applied instantly on the next load so the
// header shows the configured name even before the API answers.
const BRANDING_CACHE_KEY = "cw-branding-v1";

function readCachedBranding() {
  try {
    const cached = JSON.parse(localStorage.getItem(BRANDING_CACHE_KEY) || "null");
    return cached && typeof cached === "object" ? cached : null;
  } catch {
    return null;
  }
}

function writeCachedBranding(assistantName, logoUrl) {
  try {
    const cached = readCachedBranding() || {};
    if (assistantName) cached.assistantName = assistantName;
    // Blob object URLs die with the page and data: URLs can be large: keep only https.
    if (logoUrl && /^https:/i.test(logoUrl)) cached.logoUrl = logoUrl;
    else if (logoUrl) delete cached.logoUrl;
    localStorage.setItem(BRANDING_CACHE_KEY, JSON.stringify(cached));
  } catch {
    // Storage blocked: branding still applies for this page.
  }
}

export function applyCachedBranding() {
  const cached = readCachedBranding();
  if (cached?.assistantName || cached?.logoUrl) {
    applyBranding(
      { assistantName: cached.assistantName || null, logoUrl: cached.logoUrl || null },
      { persist: false },
    );
  }
}

export function onCustomerSessionReady() {
  if (!brandingWaitingForSession) return;
  brandingWaitingForSession = false;
  void refreshBranding({ force: true });
}

export function updateEmptyStateGreeting() {
  const greeting = body.querySelector(".cw-empty-greeting");
  if (greeting) {
    const greetingName = userName ? `Hi ${userName},` : "Hi,";
    greeting.textContent =
      `${greetingName} I'm your ${state.assistantDisplayName}. ` +
      "I'm here to answer using the official Apps365 KB.";
  }
}

export function syncBrandLogos(root = document) {
  root.querySelectorAll("[data-brand-logo]").forEach((image) => {
    image.onerror = () => {
      if (
        image.getAttribute("src") !== currentBrandLogoUrl ||
        currentBrandLogoUrl === DEFAULT_BRAND_LOGO_URL
      ) {
        return;
      }
      applyBrandLogo(DEFAULT_BRAND_LOGO_URL);
    };
    image.src = currentBrandLogoUrl;
  });
}

function applyBrandLogo(source) {
  currentBrandLogoUrl = source || DEFAULT_BRAND_LOGO_URL;
  syncBrandLogos();
}

function applyBranding({ assistantName, logoUrl }, { persist = true } = {}) {
  if (persist && (assistantName || logoUrl)) writeCachedBranding(assistantName, logoUrl);
  if (assistantName) {
    state.assistantDisplayName = assistantName;
    if (sidebarBrandTitle) sidebarBrandTitle.textContent = assistantName;
    // Host pages may embed their own widget markup without the id: match by class too.
    document.querySelectorAll(".cw-sidebar-brand-title").forEach((el) => {
      el.textContent = assistantName;
    });
    updateHeaderForCurrentView();
    updateEmptyStateGreeting();
    body
      .querySelector("#cw-loading")
      ?.setAttribute("aria-label", `${assistantName} is typing`);
  }
  if (logoUrl) applyBrandLogo(logoUrl);
}

// Never blocks init or chat: failures are logged and default branding stays.
export const branding = createBrandingController({
  apiRequest: brandingApiRequest,
  defaultLogoUrl: DEFAULT_BRAND_LOGO_URL,
  onApply: applyBranding,
  cooldownMs: BRANDING_REFRESH_COOLDOWN_MS,
});
export const refreshBranding = (options) => branding.refresh(options);
