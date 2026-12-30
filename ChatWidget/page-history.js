// The last pages opened on this site, kept in this browser and shared by its tabs. Sent only when
// the customer asks for a live agent: saved in the chat's PageUrl after the page the chat started on.
// Path and time only: never the query string, the hash or anything typed.
const STORAGE_KEY = "cw-page-history-v1";
const MAX_PAGES = 10;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PATH = 500;
const SEPARATOR = " | "; // An address never contains a space.

function readPages() {
  try {
    const pages = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    if (!Array.isArray(pages)) return [];
    const oldest = Date.now() - MAX_AGE_MS;
    return pages.filter((page) => typeof page?.path === "string" && /^\/\S*$/.test(page.path) &&
      Date.parse(page.time) >= oldest).slice(-MAX_PAGES);
  } catch {
    return []; // Storage is blocked or unreadable.
  }
}

/** Opening a page again moves it to the end. */
export function recordPage(pathname = window.location.pathname) {
  try {
    const path = pathname.replace(/\/index\.html?$/i, "/");
    if (path.length > MAX_PATH) return;
    const pages = readPages().filter((page) => page.path !== path);
    pages.push({ path, time: new Date().toISOString() });
    localStorage.setItem(STORAGE_KEY, JSON.stringify(pages.slice(-MAX_PAGES)));
  } catch { /* Storage is blocked or full: the chat works without the history. */ }
}

/** An address without its query string and hash. */
export function plainUrl(href = window.location.href) {
  return String(href).split(/[?#]/)[0];
}

/** Line 1: where the chat started. Then "URL | ISO time" for each page, oldest first. */
export function withPageHistory(pageUrl) {
  const start = plainUrl(String(pageUrl || "").split("\n")[0] || undefined);
  return [start, ...readPages().map((page) => window.location.origin + page.path + SEPARATOR + page.time)].join("\n");
}

function lastVisit(pageUrl) {
  return Date.parse(String(pageUrl || "").split("\n").pop().split(SEPARATOR)[1]) || 0;
}

/** Two copies of one chat's PageUrl: keeps the one from the latest escalation. */
export function newerPageHistory(own, other) {
  return lastVisit(other) > lastVisit(own) ? other : own;
}
