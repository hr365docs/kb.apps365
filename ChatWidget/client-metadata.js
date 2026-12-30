// Best-effort, coarse client metadata. No permission prompts or precise location.
import { state } from "./state.js";
import { CLIENT_METADATA_TIMEOUT_MS, IP_LOCATION_API_BASE_URL, PUBLIC_IP_URL, canUseRemotePersistence } from "./config.js";

let collection;
let onConversationUpdated;
const trackedConversations = new Set();
const text = (value, max = 255) => typeof value === "string" ? value.trim().slice(0, max) : "";

export function detectClientEnvironment(nav = globalThis.navigator || {}) {
  const ua = text(nav.userAgent, 2048);
  const hints = nav.userAgentData;
  const brands = Array.isArray(hints?.brands) ? hints.brands : [];
  const brand = ["Microsoft Edge", "Opera", "Samsung Internet", "Google Chrome", "Chromium"]
    .map((name) => brands.find((entry) => entry.brand === name)).find(Boolean);
  let userBrowser = brand ? [text(brand.brand), text(brand.version)].filter(Boolean).join(" ") : "";
  if (!userBrowser) {
    const browsers = [[/Edg(?:e|A|iOS)?\/([\d.]+)/, "Microsoft Edge"], [/OPR\/([\d.]+)/, "Opera"],
      [/SamsungBrowser\/([\d.]+)/, "Samsung Internet"], [/(?:Firefox|FxiOS)\/([\d.]+)/, "Firefox"],
      [/(?:Chrome|CriOS)\/([\d.]+)/, "Google Chrome"], [/Version\/([\d.]+).*Safari\//, "Safari"]];
    for (const [pattern, name] of browsers) {
      const match = ua.match(pattern);
      if (match) { userBrowser = `${name} ${match[1]}`; break; }
    }
  }
  // Low-entropy UA hints only; do not request fingerprinting-oriented details.
  let userOS = text(hints?.platform);
  if (!userOS || userOS === "Unknown") {
    if (/iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && nav.maxTouchPoints > 1)) userOS = /iPad|Macintosh/.test(ua) ? "iPadOS" : "iOS";
    else if (/Android/.test(ua)) userOS = "Android";
    else if (/Windows/.test(ua)) userOS = "Windows";
    else if (/CrOS/.test(ua)) userOS = "Chrome OS";
    else if (/Macintosh|Mac OS X/.test(ua)) userOS = "macOS";
    else if (/Linux/.test(ua)) userOS = "Linux";
    else userOS = "";
  }
  return { userBrowser: text(userBrowser), userOS };
}

export function getClientMetadata() {
  return { userBrowser: state.userBrowser || "", userOS: state.userOS || "", userLocation: state.userLocation || "" };
}

export function getActivityMetadata() {
  return {
    pageUrl: window.location.href,
    userIp: state.userPublicIp || "",
    ...getClientMetadata(),
    // Anonymous bot chats still use the bot's writer; the email-scoped widget
    // save endpoint cannot create them. Preserve any caller-supplied flag.
    clientPersistsConversation: canUseRemotePersistence && Boolean(state.currentUserEmail),
    // Tells the bot this client verifies OTPs in a dialog.
    otpDialog: true,
    // And asks for the work email there too.
    emailDialog: true,
    // Verification texts are not needed in the chat.
    verificationInDialog: true,
  };
}

function enrichConversation(conv) {
  let changed = false;
  for (const [key, value] of Object.entries({ userIp: state.userPublicIp, ...getClientMetadata() })) {
    if (!conv[key] && value) { conv[key] = value; changed = true; }
  }
  return changed;
}

export function trackConversationMetadata(conv) {
  trackedConversations.add(conv);
  enrichConversation(conv);
}

function notifyEnrichment() {
  // Only this visit's newly created conversations are eligible. Reading an old
  // chat must not replace its original device/location with the current device.
  for (const conv of trackedConversations) {
    if (enrichConversation(conv)) {
      try { onConversationUpdated?.(conv); } catch { /* Metadata never interrupts chat. */ }
    }
  }
}

async function readJson(url) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      (async () => {
        const response = await fetch(url, { signal: controller.signal, credentials: "omit", referrerPolicy: "no-referrer" });
        if (!response.ok) throw new Error("Metadata lookup unavailable");
        return response.json();
      })(),
      new Promise((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error("Metadata lookup timed out")); }, CLIENT_METADATA_TIMEOUT_MS);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

export function collectClientMetadata(onUpdated) {
  if (onUpdated) onConversationUpdated = onUpdated;
  if (collection) return collection;
  try { Object.assign(state, detectClientEnvironment()); } catch { /* Unavailable browser APIs. */ }
  collection = (async () => {
    try {
      const data = await readJson(PUBLIC_IP_URL);
      const ip = text(data?.ip, 64);
      if (!ip || !/^[\da-fA-F:.]+$/.test(ip)) return;
      state.userPublicIp = ip;
      notifyEnrichment();
      const location = await readJson(`${IP_LOCATION_API_BASE_URL}/${encodeURIComponent(ip)}/json/`);
      if (location?.error) return;
      // Deliberately discard coordinates, postal codes, network and other data.
      state.userLocation = [...new Set([location?.city, location?.region, location?.country_name]
        .map((value) => text(value, 150)).filter(Boolean))].join(", ");
      notifyEnrichment();
    } catch { /* Blocked, offline, timed out or rate limited: location stays empty. */ }
  })();
  return collection;
}
