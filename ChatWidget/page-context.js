// The guide page and section on screen, sent with each question so "explain this" means what the
// visitor is looking at. Read when the message is sent; not saved in the chat messages.
const MAX_TEXT = 1500;
const MAX_LABEL = 160;
const PRODUCT_FRAME_ID = "cw-product-content";
// The address bar already shows the next page while it loads in the frame; this document stays the first one.
const firstPath = window.location.pathname;
const NOT_CONTENT = "nav, footer, #footer-container, header, aside, script, style, noscript, template, .modal, #cw-widget, #cw-fab, #webchat";
const BLOCK = "p, li, tr, td, th, dt, dd, pre, div, h1, h2, h3, h4, h5, h6";

const clean = (value) => (value || "").replace(/\s+/g, " ").trim();
const isShown = (element) => element.getClientRects().length > 0;
const isContent = (element) => !element.closest(NOT_CONTENT) && isShown(element);

/** With the chat open, pages load in a frame above the page the widget started on. */
function visibleWindow() {
  const frame = document.getElementById(PRODUCT_FRAME_ID);
  if (!frame || frame.style.display === "none") return window;
  try { return frame.contentDocument?.body ? frame.contentWindow : window; }
  catch { return window; }
}

/** How far down the screen the section being read starts. Moves down near the end of the page, where the last headings cannot scroll higher. */
function readingLine(view) {
  const height = view.innerHeight;
  const top = height * 0.35;
  const range = height - top;
  const left = view.document.documentElement.scrollHeight - height - view.scrollY;
  const nearEnd = Math.min(1, Math.max(0, 1 - left / range));
  return top + range * nearEnd * Math.min(1, view.scrollY / range);
}

function lastAbove(elements, line) {
  return elements.filter((element) => element.getBoundingClientRect().top < line).pop();
}

/** Visible text in page order, from one element up to the next heading. */
function textBetween(doc, root, start, end) {
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  if (start) walker.currentNode = start;
  let text = "";
  let block = null;
  while (walker.nextNode() && text.length < MAX_TEXT * 1.5) {
    const node = walker.currentNode;
    if (end && (end.contains(node) || end.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)) break;
    const parent = node.parentElement;
    if (!node.data.trim() || !parent || !isContent(parent)) continue;
    const nodeBlock = parent.closest(BLOCK);
    text += (nodeBlock === block ? "" : " ") + node.data;
    block = nodeBlock;
  }
  return clean(text);
}

/** The part of a long section that is on screen, or its start. */
function firstBlockOnScreen(root, start, end) {
  return [...root.querySelectorAll("p, li, tr, h4, h5, h6")].find((element) =>
    start.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING &&
    !(end && end.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) &&
    isContent(element) && element.getBoundingClientRect().bottom > 0);
}

export function getPageContext() {
  try {
    const view = visibleWindow();
    const doc = view.document;
    const root = doc.getElementById("content") || doc.body;
    const path = view === window ? firstPath : view.location.pathname;
    const line = readingLine(view);
    const headings = [...root.querySelectorAll("h2, h3")].filter((h) => isContent(h) && clean(h.textContent));
    const first = headings[0];
    const heading = lastAbove(headings, line) ||
      (first && first.getBoundingClientRect().top < view.innerHeight ? first : undefined);
    const next = heading ? headings[headings.indexOf(heading) + 1] : first;
    // Guide pages also use smaller headings for the steps inside a section.
    const parts = [...root.querySelectorAll("h4, h5, h6")].filter((h) => isContent(h) && clean(h.textContent) &&
      (!heading || heading.compareDocumentPosition(h) & Node.DOCUMENT_POSITION_FOLLOWING) &&
      !(next && next.compareDocumentPosition(h) & Node.DOCUMENT_POSITION_FOLLOWING));
    const part = lastAbove(parts, line);
    const start = part || heading;
    const end = part ? parts[parts.indexOf(part) + 1] || next : next;
    let text = textBetween(doc, root, start, end);
    if (start && text.length > MAX_TEXT && start.getBoundingClientRect().bottom < 0) {
      const onScreen = firstBlockOnScreen(root, start, end);
      if (onScreen) text = textBetween(doc, root, onScreen, end);
    }
    // A title with nothing of its own: what follows says what it is about.
    if (end && text.length < clean(start?.textContent).length + 20) text = textBetween(doc, root, start, undefined);
    const label = (value) => clean(value).slice(0, MAX_LABEL);
    return {
      path: path.slice(0, 300),
      product: label(path.split("/").filter(Boolean)[0]) || "home",
      title: label(doc.title),
      section: label(heading?.textContent),
      subsection: label(part?.textContent),
      text: text.slice(0, MAX_TEXT),
    };
  } catch {
    return undefined; // The question is still sent without it.
  }
}
