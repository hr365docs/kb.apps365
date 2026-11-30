(function () {
    "use strict";

    // ========================================
    // CONFIGURATION
    // ========================================

    const GITHUB = {
        owner: "vikascubiclogics",
        repo: "KBPortal",
        branch: "main",
        folder: "main/",
        batchSize: 4
    };

    const PRODUCTS = {
        helpdesk: {
            name: "Helpdesk 365",
            routes: ["sharepoint-helpdesk", "helpdesk-365", "helpdesk"],
            keywords: ["helpdesk 365", "helpdesk", "help desk"],
            folders: ["main/helpdesk/", "main/helpdesk-365/", "main/HD/"]
        },
        onboarding: {
            name: "Employee Onboarding 365",
            routes: ["sharepoint-employee-onboarding", "employee-onboarding", "onboarding"],
            keywords: ["employee onboarding", "onboarding 365", "onboarding"],
            folders: ["main/onboarding/", "main/employee-onboarding/"]
        },
        hrms: {
            name: "HR365 HRMS",
            routes: ["HRMS365", "HRMS-HR365", "hrms"],
            keywords: ["hrms", "hr365"],
            folders: ["main/hrms/", "main/HRMS/"]
        },
        asset: {
            name: "Asset 365",
            routes: [
                "asset-management-365",
                "asset-management",
                "asset-365",
                "asset365",
                "asset"
            ],
            keywords: [
                "asset management 365",
                "asset management",
                "asset 365",
                "asset365"
            ],
            folders: [
                "main/asset/",
                "main/Asset/",
                "main/asset-365/",
                "main/asset-management/",
                "main/Asset-Management/",
                "main/AM/"
            ]
        },
        expense: {
            name: "Expense 365",
            routes: ["expense-management", "expense-365"],
            keywords: ["expense 365", "expense365"],
            folders: ["main/expense/", "main/Expense/"]
        },
        recruitment: {
            name: "Recruitment Management 365",
            routes: ["recruitment-management", "recruitment"],
            keywords: ["recruitment management 365", "recruitment 365"],
            folders: ["main/recruitment/"]
        }
    };

    // ========================================
    // DOM ELEMENTS
    // ========================================

    const $ = id => document.getElementById(id);

    const elements = {
        main: document.querySelector(".how-to-section"),
        headerBox: document.querySelector(".how-to-header"),
        toolbar: document.querySelector(".how-to-toolbar"),
        cards: $("articlesContainer"),
        search: $("articleSearch"),
        count: $("articleCount"),
        empty: $("emptyMessage"),
        emptyDescription: $("emptyDescription"),
        title: $("pageTitle"),
        description: $("pageDescription")
    };

    // Create full-page article view container inside <main>
    const articleView = document.createElement("div");
    articleView.id = "fullArticleView";
    articleView.hidden = true;
    elements.main.appendChild(articleView);

    let articles = [];
    let loading = false;

    const normalize = value => String(value || "").trim().toLowerCase();

    // ========================================
    // PRODUCT DETECTION
    // ========================================

    function matchProduct(value) {
        const text = normalize(value);
        if (PRODUCTS[text]) return text;

        for (const [key, product] of Object.entries(PRODUCTS)) {
            if (product.routes.some(route => text.includes(normalize(route)))) {
                return key;
            }
        }
        return null;
    }

    function detectProduct() {
        const params = new URLSearchParams(window.location.search);
        const product = params.get("product") || params.get("source");
        if (product) return matchProduct(product);

        const current = matchProduct(window.location.pathname);
        if (current) return current;

        if (document.referrer) {
            try {
                const ref = new URL(document.referrer);
                if (ref.origin === window.location.origin) {
                    return matchProduct(ref.pathname);
                }
            } catch (error) { }
        }
        return null;
    }

    const CURRENT_PRODUCT = detectProduct();

    function updateHeading() {
        if (!CURRENT_PRODUCT) {
            elements.title.textContent = "How-to Guides";
            elements.description.textContent = "Select a product to view its guides.";
            return;
        }
        const product = PRODUCTS[CURRENT_PRODUCT];
        elements.title.textContent = product.name + " How-to Guides";
        elements.description.textContent =
            "Step-by-step tutorials, setup guides, and product documentation.";
    }

    // ========================================
    // GITHUB URL HELPERS
    // ========================================

    function encodePath(path) {
        return path.split("/").map(encodeURIComponent).join("/");
    }

    function rawURL(path) {
        return (
            "https://raw.githubusercontent.com/" +
            GITHUB.owner + "/" +
            GITHUB.repo + "/" +
            GITHUB.branch + "/" +
            encodePath(path)
        );
    }

    function fixResourceURLs(element, sourceURL) {
        const attributes = ["href", "src", "poster"];
        const nodes = [element, ...element.querySelectorAll("*")];

        nodes.forEach(node => {
            attributes.forEach(attribute => {
                const value = node.getAttribute(attribute);
                if (!value || value.startsWith("#") || /^(data:|javascript:)/i.test(value)) {
                    return;
                }
                try {
                    const absolute = new URL(value, sourceURL);
                    if (absolute.protocol === "http:" || absolute.protocol === "https:") {
                        node.setAttribute(attribute, absolute.href);
                    }
                } catch (error) { }
            });
        });
    }

    function fallbackTitle(path) {
        return path.split("/").pop().replace(/\.html?$/i, "").replace(/[-_]/g, " ");
    }

    function formatDate(value) {
        if (!value) return "Date unavailable";
        const date = new Date(value);
        if (!Number.isFinite(date.getTime())) return "Date unavailable";
        return date.toLocaleDateString("en-US", {
            month: "short",
            day: "numeric",
            year: "numeric"
        });
    }

    // ========================================
    // ARTICLE DATA EXTRACTION
    // ========================================

    function readBalancedObject(text, start) {
        let depth = 0, quoted = false, escaped = false;
        for (let i = start; i < text.length; i++) {
            const char = text[i];
            if (quoted) {
                if (escaped) escaped = false;
                else if (char === "\\") escaped = true;
                else if (char === '"') quoted = false;
                continue;
            }
            if (char === '"') quoted = true;
            else if (char === "{") depth++;
            else if (char === "}") {
                depth--;
                if (depth === 0) return text.slice(start, i + 1);
            }
        }
        return null;
    }

    function parseArticleData(doc) {
        const metadata = doc.getElementById("article-data");
        if (metadata) {
            try {
                return JSON.parse(metadata.textContent);
            } catch (error) {
                console.warn("Invalid article-data JSON");
            }
        }

        for (const script of doc.querySelectorAll("script")) {
            if (script.src) continue;
            const text = script.textContent || "";
            const match = /\bArticleData\s*=\s*/.exec(text);
            if (!match) continue;

            const start = match.index + match[0].length;
            const remaining = text.slice(start).trimStart();

            try {
                if (remaining.startsWith("{")) {
                    const raw = readBalancedObject(remaining, 0);
                    if (raw) return JSON.parse(raw);
                }
                if (remaining.startsWith('"')) {
                    let end = 1, escaped = false;
                    for (; end < remaining.length; end++) {
                        const c = remaining[end];
                        if (escaped) escaped = false;
                        else if (c === "\\") escaped = true;
                        else if (c === '"') break;
                    }
                    const str = JSON.parse(remaining.slice(0, end + 1));
                    return JSON.parse(str);
                }
            } catch (error) {
                console.warn("Could not parse ArticleData.");
            }
        }
        return {};
    }

    function getMeta(doc, name) {
        const meta = Array.from(doc.querySelectorAll("meta")).find(
            item => item.getAttribute("name") === name || item.getAttribute("property") === name
        );
        return meta?.getAttribute("content") || "";
    }

    function parseArticle(path, html) {
        const doc = new DOMParser().parseFromString(html, "text/html");
        const data = parseArticleData(doc);

        const title =
            data.title ||
            data.metaTitle ||
            doc.querySelector("h1")?.textContent?.trim() ||
            doc.title ||
            fallbackTitle(path);

        const date =
            data.updatedDate ||
            getMeta(doc, "article:modified_time") ||
            getMeta(doc, "article:published_time") ||
            getMeta(doc, "date") ||
            "";

        const text = (doc.querySelector("article") || doc.body)?.textContent || "";
        const words = text.trim().split(/\s+/).filter(Boolean).length;
        const estimatedTime = Math.max(1, Math.ceil(words / 225));

        return {
            path,
            html,
            title: String(title).trim(),
            date,
            readTime: parseInt(data.readTime, 10) || estimatedTime,
            category: data.badge || "How-to",
            description:
                data.lede ||
                data.metaDescription ||
                getMeta(doc, "description") ||
                "",
            product: data.product || "",
            sidebarApp: data.sidebarApp || "",
            crumbApp: data.crumbApp || ""
        };
    }

    // ========================================
    // ARTICLE PRODUCT MATCHING
    // ========================================

    function articleProduct(article) {
        if (article.product) return matchProduct(article.product);

        const metadata = normalize(article.sidebarApp + " " + article.crumbApp);
        for (const [key, product] of Object.entries(PRODUCTS)) {
            if (product.keywords.some(keyword => metadata.includes(normalize(keyword)))) {
                return key;
            }
        }

        const path = normalize(article.path);
        for (const [key, product] of Object.entries(PRODUCTS)) {
            if (product.folders.some(folder => path.startsWith(normalize(folder)))) {
                return key;
            }
        }

        const title = normalize(article.title);
        for (const [key, product] of Object.entries(PRODUCTS)) {
            if (product.keywords.some(keyword => title.includes(normalize(keyword)))) {
                return key;
            }
        }

        return null;
    }

    // ========================================
    // CARD CREATION & RENDERING
    // ========================================

    function createCard(article) {
        const card = document.createElement("article");
        card.className = "how-to-card";

        const badge = document.createElement("span");
        badge.className = "how-to-category";
        badge.textContent = article.category;

        const title = document.createElement("h3");
        title.textContent = article.title;

        const description = document.createElement("p");
        description.className = "how-to-description";
        description.textContent = article.description;
        if (!article.description) description.hidden = true;

        const footer = document.createElement("div");
        footer.className = "how-to-card-footer";

        const meta = document.createElement("div");
        meta.className = "how-to-meta";

        const date = document.createElement("span");
        date.textContent = "📅 " + formatDate(article.date);

        const time = document.createElement("span");
        time.textContent = "◷ " + article.readTime + " min read";

        meta.append(date, time);

        const button = document.createElement("button");
        button.type = "button";
        button.className = "how-to-read";
        button.textContent = "Read Article →";
        button.addEventListener("click", () => openArticle(article, true));

        footer.append(meta, button);
        card.append(badge, title, description, footer);

        return card;
    }

    function renderArticles() {
        const query = normalize(elements.search.value);

        const filtered = articles.filter(article => {
            if (articleProduct(article) !== CURRENT_PRODUCT) return false;
            const text = normalize(
                article.title + " " + article.description + " " + article.category
            );
            return text.includes(query);
        });

        const fragment = document.createDocumentFragment();
        filtered.forEach(article => fragment.appendChild(createCard(article)));

        elements.cards.replaceChildren(fragment);
        elements.empty.hidden = loading || filtered.length > 0;

        elements.count.textContent = loading
            ? filtered.length + " guides loaded..."
            : filtered.length + " How-to Guides Found";

        if (!loading && filtered.length === 0) {
            elements.emptyDescription.textContent = query
                ? "Try another search keyword."
                : "No matching product guides found.";
        }
    }

    // ========================================
    // FULL-PAGE ARTICLE VIEW (NO POPUP)
    // ========================================

    function openArticle(article, pushHistory = true) {
        const doc = new DOMParser().parseFromString(article.html, "text/html");
        const directory = article.path.substring(0, article.path.lastIndexOf("/") + 1);
        const baseHref = rawURL(directory);

        // 1. Remove any previous article-specific styles
        document.querySelectorAll("[data-dynamic-article-style]").forEach(el => el.remove());

        // 2. Import <style> and article <link rel="stylesheet"> from the fetched HTML <head>
        doc.querySelectorAll("head style, head link[rel='stylesheet']").forEach(tag => {
            const href = tag.getAttribute("href") || "";
            if (/bootstrap|themify|style\.min\.css/i.test(href)) return;

            const copy = document.importNode(tag, true);
            if (copy.tagName === "LINK" && href) {
                fixResourceURLs(copy, baseHref);
            }
            copy.setAttribute("data-dynamic-article-style", "true");
            document.head.appendChild(copy);
        });

        // 3. Extract main article body without duplicating external header/footer
        const contentSource =
            doc.querySelector("main") ||
            doc.querySelector("article") ||
            doc.body;

        const clonedContent = document.importNode(contentSource, true);

        // Remove duplicate header/footer/navbar, oversized logos, and the "On this page" / "Applies to" sidebar
        clonedContent
            .querySelectorAll(
                "header, footer, nav.navbar, aside, .kb-sidebar, .article-sidebar, [class*='toc'], [class*='on-this-page'], [class*='assistant'], img[src*='app365.png'], img[src*='apps365']"
            )
            .forEach(el => el.remove());

        // Remove the "How-to · 5 min read · Updated ..." metadata line
        clonedContent
            .querySelectorAll(".kb-meta, .article-meta, [class*='meta']")
            .forEach(el => {
                if (/min read|updated/i.test(el.textContent)) {
                    el.remove();
                }
            });

        // Fallback cleanup by text in case the bottom block uses generic <div> tags
        clonedContent.querySelectorAll("div, section").forEach(el => {
            const text = (el.textContent || "").trim();
            if (
                text.startsWith("On this page") &&
                text.includes("Applies to")
            ) {
                el.remove();
            }
        });

        // Fix relative image/link URLs so article screenshots load from GitHub
        fixResourceURLs(clonedContent, baseHref);

        // 4. Back button bar
        const navBar = document.createElement("div");
        navBar.className = "article-back-bar";

        const backBtn = document.createElement("button");
        backBtn.type = "button";
        backBtn.className = "how-to-read";
        backBtn.textContent = "← Back to All Guides";
        backBtn.addEventListener("click", () => closeArticle(true));
        navBar.appendChild(backBtn);

        // 5. Render directly inside main page container
        articleView.replaceChildren(navBar, clonedContent);

        // Hide guide list & show full article
        elements.headerBox.hidden = true;
        elements.toolbar.hidden = true;
        elements.cards.hidden = true;
        elements.empty.hidden = true;
        articleView.hidden = false;

        document.title = article.title + " | Apps365";
        window.scrollTo({ top: 0, behavior: "smooth" });

        if (pushHistory) {
            const url = new URL(window.location.href);
            url.searchParams.set("article", article.path);
            window.history.pushState({ articlePath: article.path }, "", url);
        }
    }

    function closeArticle(pushHistory = true) {
        document.querySelectorAll("[data-dynamic-article-style]").forEach(el => el.remove());

        articleView.hidden = true;
        articleView.replaceChildren();

        elements.headerBox.hidden = false;
        elements.toolbar.hidden = false;
        elements.cards.hidden = false;
        renderArticles();

        document.title = "How-to Guides | Apps365";
        window.scrollTo({ top: 0, behavior: "smooth" });

        if (pushHistory) {
            const url = new URL(window.location.href);
            url.searchParams.delete("article");
            window.history.pushState({}, "", url);
        }
    }

    // Handle browser Back/Forward buttons
    window.addEventListener("popstate", () => {
        const params = new URLSearchParams(window.location.search);
        const articlePath = params.get("article");
        if (articlePath) {
            const found = articles.find(a => a.path === articlePath);
            if (found) openArticle(found, false);
        } else {
            closeArticle(false);
        }
    });

    elements.search.addEventListener("input", renderArticles);

    // ========================================
    // GITHUB LOADER
    // ========================================

    async function fetchArticle(file) {
        const response = await fetch(rawURL(file.path));
        if (!response.ok) throw new Error("Failed to fetch " + file.path);
        return parseArticle(file.path, await response.text());
    }

    async function loadArticles() {
        if (!CURRENT_PRODUCT) {
            elements.count.textContent = "Product not identified.";
            elements.empty.hidden = false;
            elements.emptyDescription.textContent =
                "Use ?product=helpdesk, ?product=onboarding, or another product.";
            return;
        }

        loading = true;
        elements.count.textContent =
            "Loading " + PRODUCTS[CURRENT_PRODUCT].name + " guides...";

        const requestedArticle = new URLSearchParams(window.location.search).get("article");

        try {
            // 1. Fetch all branches in the repo automatically
            const branchesRes = await fetch(
                `https://api.github.com/repos/${GITHUB.owner}/${GITHUB.repo}/branches`
            );
            const branches = branchesRes.ok
                ? (await branchesRes.json()).map(b => b.name)
                : [GITHUB.branch];

            let allFiles = [];

            for (const branch of branches) {
                const treeURL =
                    `https://api.github.com/repos/${GITHUB.owner}/${GITHUB.repo}/git/trees/${branch}?recursive=1`;
                const response = await fetch(treeURL);
                if (!response.ok) continue;

                const data = await response.json();
                const htmlFiles = (data.tree || [])
                    .filter(f => f.type === "blob" && /\.html?$/i.test(f.path))
                    .map(f => ({ ...f, branch }));

                allFiles.push(...htmlFiles);
            }

            // Deduplicate by file path (preferring main branch)
            const seen = new Set();
            const files = allFiles.filter(f => {
                if (seen.has(f.path)) return false;
                seen.add(f.path);
                return true;
            });

            let failed = 0;

            for (let i = 0; i < files.length; i += GITHUB.batchSize) {
                const batch = files.slice(i, i + GITHUB.batchSize);
                const results = await Promise.allSettled(
                    batch.map(async file => {
                        const url = `https://raw.githubusercontent.com/${GITHUB.owner}/${GITHUB.repo}/${file.branch}/${encodePath(file.path)}`;
                        const res = await fetch(url);
                        if (!res.ok) throw new Error("Failed: " + file.path);
                        return parseArticle(file.path, await res.text());
                    })
                );

                results.forEach(result => {
                    if (result.status === "fulfilled") {
                        articles.push(result.value);
                    } else {
                        failed++;
                    }
                });

                articles.sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));

                if (requestedArticle && articleView.hidden) {
                    const match = articles.find(a => a.path === requestedArticle);
                    if (match) {
                        openArticle(match, false);
                        continue;
                    }
                }

                if (articleView.hidden) renderArticles();
            }

            loading = false;
            if (articleView.hidden) renderArticles();

            if (failed) {
                elements.count.textContent += " (" + failed + " failed)";
            }
        } catch (error) {
            loading = false;
            elements.count.textContent = "Unable to load articles: " + error.message;
            elements.empty.hidden = false;
            elements.emptyDescription.textContent = "Check GitHub repository access.";
        }
    }

    // ========================================
    // INITIALIZE
    // ========================================

    updateHeading();
    loadArticles();
})();