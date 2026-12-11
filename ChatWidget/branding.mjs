// Branding saved by the SharePoint webpart (HR365CASettings.AllSettings) applied to the chat widget.
// Pure helpers plus a controller that takes its API access by injection so it can be tested.
// The browser never talks to SharePoint: settings and the logo file come from the Node API.

// Fallback only: used when HR365CASettings has no AssistantName or cannot be read.
export const DEFAULT_ASSISTANT_DISPLAY_NAME = "Apps 365 AI Assistant";
export const BRANDING_SETTINGS_LIST_TITLE = "HR365CASettings";

const DATA_IMAGE_URL =
  /^data:image\/(?:avif|bmp|gif|jpe?g|png|svg\+xml|webp)(?:;[^,]*)?,/i;

// The configured AssistantName is shown exactly as saved; nothing is appended.
export function formatAssistantDisplayName(value) {
  const name = String(value ?? "").trim();
  return name || DEFAULT_ASSISTANT_DISPLAY_NAME;
}

// AllSettings is JSON stored in a Note field; anything unusable yields {}.
export function parseAllSettings(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
}

// Returns { dataUrl } for legacy data:image values, { serverRelativePath } for a logo that
// belongs to the configured site, or null for anything else.
export function resolveBrandLogoUrl(value, siteUrl) {
  const rawUrl = String(value ?? "").trim();
  if (!rawUrl) return null;
  if (DATA_IMAGE_URL.test(rawUrl)) return { dataUrl: rawUrl };
  if (rawUrl.startsWith("//") || rawUrl.includes("\\")) return null;

  let site;
  let logoUrl;
  try {
    site = new URL(siteUrl);
    logoUrl = rawUrl.startsWith("/") ? new URL(rawUrl, site) : new URL(rawUrl);
  } catch {
    return null;
  }
  if (
    logoUrl.protocol !== "https:" ||
    logoUrl.username ||
    logoUrl.password ||
    logoUrl.origin !== site.origin
  ) {
    return null;
  }

  const sitePath = `${site.pathname.replace(/\/+$/, "")}/`;
  if (!logoUrl.pathname.startsWith(sitePath)) return null;
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(logoUrl.pathname);
  } catch {
    return null;
  }
  if (decodedPath.split("/").includes("..")) return null;
  return { serverRelativePath: decodedPath };
}

export const BRANDING_NO_SESSION = "BRANDING_NO_SESSION";
export const BRANDING_SETTINGS_PATH = "/api/chat/branding";
export const BRANDING_LOGO_PATH = "/api/chat/branding/logo";

export function createBrandingController({
  apiRequest,
  defaultLogoUrl,
  onApply,
  createObjectURL = (blob) => URL.createObjectURL(blob),
  revokeObjectURL = (url) => URL.revokeObjectURL(url),
  log = console,
  now = () => Date.now(),
  cooldownMs = 15_000,
}) {
  let inFlight = null;
  let lastAttemptAt = 0;
  let objectUrl = "";
  let destroyed = false;

  function releaseObjectUrl(keep = "") {
    if (objectUrl && objectUrl !== keep) revokeObjectURL(objectUrl);
    objectUrl = keep;
  }

  async function readSettings() {
    const response = await apiRequest(BRANDING_SETTINGS_PATH, {
      method: "GET",
    });
    if (response.status === 401 || response.status === 403) {
      log.warn(
        `[branding] Access denied reading ${BRANDING_SETTINGS_LIST_TITLE} (${response.status}); ` +
          "keeping existing branding. Check that the chat API can read the settings list.",
      );
      return null;
    }
    if (!response.ok) {
      throw new Error(`Settings request failed (${response.status})`);
    }
    const data = await response.json();
    // API shape: { AllSettings } (or { item: { AllSettings } }); no settings row => {}.
    const item =
      data?.item && typeof data.item === "object"
        ? data.item
        : data && Object.prototype.hasOwnProperty.call(data, "AllSettings")
          ? data
          : null;
    return { item };
  }

  // The API resolves and validates the configured logo itself (same-site files only),
  // so the browser never sends a SharePoint path or token.
  async function fetchLogoBlob() {
    const response = await apiRequest(BRANDING_LOGO_PATH, {
      method: "GET",
      headers: { Accept: "image/*" },
    });
    if (!response.ok) {
      throw new Error(`Logo request failed (${response.status})`);
    }
    const contentType = String(response.headers?.get("content-type") || "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    if (!contentType.startsWith("image/")) {
      throw new Error("Logo response was not an image");
    }
    const blob = await response.blob();
    return blob.type === contentType
      ? blob
      : new Blob([blob], { type: contentType });
  }

  async function run() {
    const settings = await readSettings();
    if (!settings || destroyed) return;

    const parsed = settings.item ? parseAllSettings(settings.item.AllSettings) : {};
    const assistantName = formatAssistantDisplayName(parsed.AssistantName);
    const rawLogo = String(parsed.BrandLogoUrl ?? "").trim();
    const dataUrl = DATA_IMAGE_URL.test(rawLogo) ? rawLogo : "";

    let logoUrl = null; // null = leave the current logo untouched
    let nextObjectUrl = "";
    if (!rawLogo) {
      logoUrl = defaultLogoUrl;
    } else if (dataUrl) {
      logoUrl = dataUrl;
    } else {
      try {
        nextObjectUrl = createObjectURL(await fetchLogoBlob());
        logoUrl = nextObjectUrl;
      } catch (error) {
        log.warn("[branding] Unable to load the configured logo", error);
      }
    }

    if (destroyed) {
      if (nextObjectUrl) revokeObjectURL(nextObjectUrl);
      return;
    }

    onApply({ assistantName, logoUrl });
    if (logoUrl !== null) releaseObjectUrl(nextObjectUrl);
  }

  function refresh({ force = false } = {}) {
    if (inFlight) return inFlight;
    if (destroyed) return Promise.resolve();
    if (!force && now() - lastAttemptAt < cooldownMs) return Promise.resolve();

    lastAttemptAt = now();
    inFlight = run()
      .catch((error) => {
        // No customer session yet is expected; the caller retries once one exists.
        if (error?.code === BRANDING_NO_SESSION) return;
        log.warn("[branding] Unable to load assistant branding", error);
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  }

  // Revokes the live object URL. Pass revive to allow refreshing again (bfcache restore).
  function cleanup({ revive = false } = {}) {
    const hadObjectUrl = Boolean(objectUrl);
    releaseObjectUrl("");
    if (hadObjectUrl) onApply({ assistantName: null, logoUrl: defaultLogoUrl });
    destroyed = !revive;
  }

  return { refresh, cleanup, getObjectUrl: () => objectUrl };
}
