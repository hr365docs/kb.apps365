// Keep the widget document alive while same-origin product pages navigate.
// Product scripts/styles run in their own document, without replacing the widget.
import { recordPage } from "./page-history.js";

const HOST_FLAG = "__CW_PERSISTENT_HOST__";

function resolveSiteLink(href, pageUrl) {
  const current = new URL(pageUrl);
  let url = new URL(href, current);
  // KB templates use absolute production links for Home/breadcrumbs. During
  // local development those links must stay on this local copy of the KB.
  if (["localhost", "127.0.0.1", "[::1]"].includes(current.hostname) &&
      url.hostname === "kb.apps365.com" && /^https?:$/.test(url.protocol)) {
    url = new URL(url.pathname + url.search + url.hash, current.origin);
  }
  return url;
}

export function isProductContentFrame(view = window) {
  try { return view.parent !== view && view.parent[HOST_FLAG] === true; }
  catch { return false; }
}

export function getProductNavigationUrl(event, pageUrl) {
  if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return null;
  const link = event.target.closest?.("a[href]");
  if (!link || link.hasAttribute("download") || (link.target && link.target !== "_self")) return null;
  const current = new URL(pageUrl);
  const url = resolveSiteLink(link.href, current.href);
  if (url.origin !== current.origin || !/^https?:$/.test(url.protocol)) return null;
  // Downloads and non-HTML resources keep their normal browser behavior.
  if (/\.[^/]+$/.test(url.pathname) && !/\.html?$/i.test(url.pathname)) return null;
  if (url.pathname === current.pathname && url.search === current.search) return null;
  return url;
}

export function installProductNavigation(shouldPersist, view = window) {
  const doc = view.document;
  let frame;
  let pending;
  let disposed = false;
  let currentUrl = view.location.href;
  const originalTitle = doc.title;
  const originalUrl = new URL(currentUrl);
  const originalIsHome = ["/", "/index.html"].includes(originalUrl.pathname);
  const originalOverflow = doc.documentElement.style.overflow;
  const inertElements = new Map();
  let showingOriginalPage = false;
  let homeHistoryPrepared = false;
  const scrollPositions = new Map();
  const hookedDocuments = new WeakSet();
  scrollPositions.set(currentUrl, [view.scrollX || 0, view.scrollY || 0]);

  function attachProductDocument(child) {
    if (new URL(child.location.href).origin !== view.location.origin) return;
    const childDoc = child.document;
    if (hookedDocuments.has(childDoc)) return;
    hookedDocuments.add(childDoc);
    childDoc.addEventListener("click", onClick);
    // Home/breadcrumb links must also work before all page resources finish loading.
    for (const link of childDoc.querySelectorAll?.('a[href^="https://kb.apps365.com"], a[href^="http://kb.apps365.com"]') || []) {
      link.href = resolveSiteLink(link.href, child.location.href).href;
    }
  }
  view.__CW_PRODUCT_DOCUMENT_READY__ = attachProductDocument;

  const rememberScroll = () => {
    try {
      const scrollingView = frame?.contentWindow && !showingOriginalPage ? frame.contentWindow : view;
      scrollPositions.set(currentUrl, [scrollingView.scrollX || 0, scrollingView.scrollY || 0]);
    }
    catch { /* A non-site destination must not affect the widget. */ }
  };

  function isOriginalPage(url) {
    if (url.origin !== originalUrl.origin) return false;
    if (originalIsHome) return ["/", "/index.html"].includes(url.pathname);
    return url.pathname === originalUrl.pathname && url.search === originalUrl.search;
  }

  function prepareHomeHistory() {
    if (homeHistoryPrepared) return;
    homeHistoryPrepared = true;
    // A directly opened product has no earlier KB page. Add Home below the
    // original product once, when persistent navigation is first used.
    if (originalIsHome || view.history.state?.cwProductNavigation ||
        view.performance?.getEntriesByType?.("navigation")?.[0]?.type !== "navigate") return;
    try {
      if (doc.referrer && new URL(doc.referrer).origin === originalUrl.origin) return;
    } catch { return; }
    const entry = { ...view.history.state, cwProductNavigation: true };
    view.history.replaceState(entry, "", new URL("/", originalUrl).href);
    view.history.pushState(entry, "", originalUrl.href);
  }

  function showOriginalPage(url, push) {
    showingOriginalPage = true;
    pending = null;
    if (frame) frame.style.display = "none";
    for (const [element, wasInert] of inertElements) element.inert = wasInert;
    inertElements.clear();
    doc.documentElement.style.overflow = originalOverflow;
    doc.title = originalTitle;
    const entry = { ...view.history.state, cwProductNavigation: true };
    if (url.href !== view.location.href) {
      if (push) view.history.pushState(entry, "", url.href);
      else view.history.replaceState(entry, "", url.href);
    }
    currentUrl = url.href;
    recordPage(url.pathname);
    const position = scrollPositions.get(url.href) || scrollPositions.get(originalUrl.href) || [0, 0];
    view.scrollTo?.(...position);
  }

  function navigate(url, push = true) {
    if (disposed) return;
    rememberScroll();
    if (push) prepareHomeHistory();
    if (isOriginalPage(url)) {
      showOriginalPage(url, push);
      return;
    }
    showingOriginalPage = false;
    pending = { url: url.href, push };
    // Record the route before loading product assets. Back must work even if
    // the user closes chat or returns Home while that document is still loading.
    if (push && url.href !== view.location.href) {
      view.history.pushState({ ...view.history.state, cwProductNavigation: true }, "", url.href);
    }
    currentUrl = url.href;
    if (!frame) {
      view[HOST_FLAG] = true;
      frame = doc.createElement("iframe");
      frame.id = "cw-product-content";
      frame.title = "Knowledge base product content";
      frame.style.cssText = "position:fixed;inset:0;width:100%;height:100%;border:0;background:#fff;z-index:999990;display:none";
      frame.addEventListener("load", onLoad);
      doc.body.appendChild(frame);
      // Replace the initial about:blank entry. Setting src for the first product
      // can add a second joint-history entry alongside the parent's pushState.
      frame.contentWindow.location.replace(url.href);
    } else {
      try { frame.contentWindow.location.replace(url.href); }
      catch { frame.src = url.href; }
    }
  }

  function onClick(event) {
    if (!frame && !shouldPersist()) return;
    // Chat transcript links keep their original behavior.
    if (event.target.closest?.("#cw-widget, #cw-fab")) return;
    const pageUrl = event.currentTarget === doc ? view.location.href : frame?.contentWindow?.location.href;
    const link = event.target.closest?.("a[href]");
    if (event.currentTarget !== doc && link && !event.defaultPrevented && event.button === 0 &&
        !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey &&
        !link.hasAttribute("download") && (!link.target || link.target === "_self")) {
      const destination = resolveSiteLink(link.href, pageUrl);
      if (/^https?:$/.test(destination.protocol) && destination.origin !== view.location.origin) {
        event.preventDefault();
        view.location.assign(destination.href);
        return;
      }
    }
    const url = getProductNavigationUrl(event, pageUrl || currentUrl);
    if (!url) return;
    event.preventDefault();
    navigate(url);
  }

  function onLoad() {
    if (disposed) return;
    if (showingOriginalPage && !pending) return;
    try {
      const child = frame.contentWindow;
      if (child.location.href === "about:blank") return;
      const url = new URL(child.location.href);
      if (url.origin !== view.location.origin) throw new Error("Navigation left the site");
      if (!child.document?.documentElement) throw new Error("Product page cannot be embedded");
      // A joint iframe-history load can arrive while the parent is traversing
      // Back/Forward. It must not replace the destination selected by the user.
      if (view.location.href !== (pending?.url || currentUrl)) return;
      attachProductDocument(child);
      // Some pages include the widget inline; prevent a second instance in the frame.
      for (const id of ["cw-widget", "cw-fab", "webchat"]) {
        const duplicate = child.document.getElementById(id);
        if (duplicate) duplicate.style.display = "none";
      }
      child.CopilotWidget = view.CopilotWidget;
      const entry = { ...view.history.state, cwProductNavigation: true };
      if (url.href !== view.location.href) {
        if (pending) view.history.replaceState(entry, "", url.href); // Redirect of the recorded route.
        else view.history.pushState(entry, "", url.href); // Native navigation inside the product.
      }
      currentUrl = url.href;
      recordPage(url.pathname);
      doc.title = child.document.title || originalTitle;
      doc.documentElement.style.overflow = "hidden";
      // Keep the old page out of keyboard/screen-reader navigation beneath the frame.
      const widget = doc.getElementById("cw-widget");
      for (const element of doc.body.children || []) {
        if (element === frame || element === widget || element.contains?.(widget) ||
            ["cw-fab", "webchat"].includes(element.id) || ["SCRIPT", "STYLE", "LINK"].includes(element.tagName)) continue;
        if (!inertElements.has(element)) inertElements.set(element, element.inert);
        element.inert = true;
      }
      frame.style.display = "block";
      if (pending?.push === false) {
        const position = scrollPositions.get(url.href);
        if (position) child.scrollTo(...position);
      }
      pending = null;
      frame.setAttribute("data-cw-page", currentUrl);
    } catch {
      // Embedding restrictions fall back to normal navigation, without ending chat.
      const destination = pending?.url;
      pending = null;
      if (destination) view.location.assign(destination);
    }
  }

  function onPopState() {
    if (frame) navigate(new URL(view.location.href), false);
  }

  doc.addEventListener("click", onClick);
  view.addEventListener("popstate", onPopState);
  return () => {
    disposed = true;
    doc.removeEventListener("click", onClick);
    view.removeEventListener("popstate", onPopState);
    frame?.removeEventListener("load", onLoad);
    delete view.__CW_PRODUCT_DOCUMENT_READY__;
  };
}
