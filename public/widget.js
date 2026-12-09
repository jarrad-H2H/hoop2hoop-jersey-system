// FILE: public/widget.js
// Self-injecting widget — no Shopify theme file edits required.
// Loaded via Shopify ScriptTag API (registered once, survives all theme updates).
// On product pages: auto-detects the product ID, checks for an H2H club mapping,
// injects the widget container + all hidden form inputs, and mounts the iframe.
// On non-product pages or unmapped products: exits silently with no visible effect.
(function () {
  // Capture base URL synchronously. document.currentScript works when Shopify
  // renders the <script> tag server-side; fall back to a DOM search in case
  // Shopify injects the tag dynamically (currentScript is null in that path).
  var baseUrl = "https://hoop2hoop-jersey-system.vercel.app";
  try {
    if (document.currentScript && document.currentScript.src) {
      baseUrl = new URL(document.currentScript.src).origin;
    } else {
      var scripts = document.querySelectorAll('script[src*="widget.js"]');
      for (var _si = scripts.length - 1; _si >= 0; _si--) {
        var _u = new URL(scripts[_si].src);
        if (_u.pathname.indexOf("widget.js") !== -1) { baseUrl = _u.origin; break; }
      }
    }
  } catch (_) {}

  var lastSentKey = "";
  var originalAtcLabel = null;

  // Module-level H2H properties: set by mount() when the widget confirms.
  // Read by the fetch interceptor below, which is installed here (IIFE start)
  // so it runs before Simple Bundles' script can snapshot window.fetch into
  // a local variable — after which patching window.fetch would have no effect.
  var h2hSharedProps = null;
  var h2hSharedPropsInjected = false; // inject-once guard: only the bundle parent gets properties
  var h2hBundlePage = false; // true when widget is on a Simple Bundles product page
  var h2hClubConfirmed = false; // true when widget has confirmed a valid H2H club mapping

  // A reserved number is held in ONE size. Wolves, 13 Nov 2026: George Bartle reserved 5XS #10,
  // the size was then switched to 4XS and Add to Cart bought a 4XS carrying "#10" (there was no
  // 4XS #10). Variant ids of the reserved size, so an add of any other size is refused; null when
  // nothing is reserved or the size can't be matched to variants. mount() supplies the drop handler.
  var h2hReservedVariantIds = null;
  var h2hOnWrongSizeAdd = null;

  // ── Guarded products (fail-closed) ───────────────────────────────────────────
  // Products that must NEVER reach the cart unless the allocator confirmed first.
  // Every other product keeps the normal behaviour (locked only once the iframe
  // reports a club mapping). A guarded product is locked from the moment this
  // script runs, and stays locked if the iframe is slow, blocked, or never answers:
  // there is no "widget failed so let them buy anyway" path.
  //   - Add to Cart is disabled and re-disabled if any app re-enables it
  //   - click / form submit are blocked in the capture phase
  //   - /cart/add requests for the product are rejected (fetch + XHR) unless the
  //     widget has confirmed, and a confirmation is good for exactly ONE add
  // Every product mapped to an active (is_client) club is guarded (since 2026-10-20; Logan
  // Thunder's packs since 2026-10-14). Those clubs have widget_config.require_widget = true,
  // so the orders webhook flags any sale that still arrives without allocator data.
  // When a club goes live or a product is mapped, add its Shopify product id + handle
  // here AND set require_widget on the club.
  var GUARDED_PRODUCT_HANDLES = {
    "blades-basketball-reversible-playing-jersey-pre-order": "10513508303147",      // Blades
    "celtics-reversible-jerseys": "10120606122283",                                 // Celtics
    "celtics-female-reversible-jerseys": "10120608055595",                          // Celtics
    "celtics-unisex-reversible-jersey-pre-order": "10556884320555",                 // Celtics made-to-order re-order
    "gaba-senior-mens-reversible-playing-jerseys": "15438340292907",                // Gladstone Senior Domestic
    "gc-rep-pack-boys": "10468386079019",                                           // Gold Coast Rep
    "gc-rep-pack-girls-1": "10468689936683",                                        // Gold Coast Rep
    "gold-coast-basketball-reversible-playing-jersey-boys": "10465572159787",       // Gold Coast Rep
    "gold-coast-basketball-reversible-playing-jersey-girls": "10465580220715",      // Gold Coast Rep
    "logan-thunder-rep-player-pack-male": "10489007833387",                         // Logan Thunder Rep
    "logan-thunder-rep-player-pack-female": "10489010192683",                       // Logan Thunder Rep
    "northside-wizards-qsl-player-pack-male": "15613394256171",                     // Northside Wizards QSL
    "northside-wizards-qsl-player-pack-female": "15616140607787",                   // Northside Wizards QSL
    "tamborine-wolves-reversible-playing-jersey": "10091944902955",                 // Wolves
    "tamborine-wolves-female-reversible-jersey": "15518697226539",                  // Wolves SLG (women's)
    "hoop2hoop-test-jersey": "10210830483755",                                      // Hoop2Hoop Test Club
    "hoop2hoop-test-jersey-female": "10431328485675",                               // Hoop2Hoop Test Club
  };
  var GUARDED_PRODUCT_IDS = {};
  Object.keys(GUARDED_PRODUCT_HANDLES).forEach(function (h) { GUARDED_PRODUCT_IDS[GUARDED_PRODUCT_HANDLES[h]] = true; });
  var GUARD_LOAD_TIMEOUT_MS = 12000;
  var h2hGuarded = false;           // true on a guarded product page
  var h2hGuardVariantIds = null;    // { variantId: true } for the guarded product (null = unknown → treat every add as guarded)
  var h2hGuardResponded = false;    // iframe has answered (config / clubConfirmed)
  var h2hGuardLabel = "Loading jersey allocator…";

  // Patch window.fetch immediately — before any Shopify app script loads.
  // Injects H2H line-item properties into the first /cart/add POST that fires
  // after the widget confirms, covering Simple Bundles and any other app
  // that calls fetch at invocation time (not via a saved reference).
  (function () {
    if (!window.fetch) return;
    var origFetch = window.fetch;
    window.fetch = function (url, options) {
      // Guarded product: reject the add outright unless the widget confirmed (one add per confirmation).
      var guardedAdd = false;
      try {
        var gUrl = typeof url === "string" ? url : (url && url.url ? String(url.url) : "");
        var gMethod = String((options && options.method) || (url && url.method) || "GET").toUpperCase();
        if (h2hGuarded && gMethod === "POST" && gUrl.indexOf("/cart/add") !== -1 && guardTouchesProduct(options && options.body)) {
          if (!(h2hSharedProps && !h2hSharedPropsInjected)) {
            guardOnBlocked();
            return guardRejectFetch("Jersey allocator not completed", "Please complete the jersey allocator on this page before adding to cart.");
          }
          if (guardWrongSize(options && options.body)) {
            if (h2hOnWrongSizeAdd) h2hOnWrongSizeAdd();
            return guardRejectFetch("Size changed", "The jersey number was reserved in a different size. Please choose your number again for this size.");
          }
          guardedAdd = true;
        }
      } catch (_) {}
      if (
        h2hSharedProps &&
        !h2hSharedPropsInjected &&
        typeof url === "string" &&
        url.indexOf("/cart/add") !== -1 &&
        options &&
        String(options.method || "").toUpperCase() === "POST" &&
        options.body
      ) {
        try {
          if (typeof options.body === "string") {
            var body = JSON.parse(options.body);
            if (body.items && Array.isArray(body.items) && body.items.length > 0) {
              body.items[0].properties = Object.assign({}, body.items[0].properties || {}, h2hSharedProps);
            } else if (body.id) {
              body.properties = Object.assign({}, body.properties || {}, h2hSharedProps);
            }
            options = Object.assign({}, options, { body: JSON.stringify(body) });
          } else if (typeof FormData !== "undefined" && options.body instanceof FormData) {
            Object.keys(h2hSharedProps).forEach(function (k) { options.body.set("properties[" + k + "]", h2hSharedProps[k]); });
          } else if (typeof URLSearchParams !== "undefined" && options.body instanceof URLSearchParams) {
            Object.keys(h2hSharedProps).forEach(function (k) { options.body.set("properties[" + k + "]", h2hSharedProps[k]); });
          }
          h2hSharedPropsInjected = true;
        } catch (_) {}
      }
      var fetchResult = origFetch.apply(this, arguments);
      if (guardedAdd && fetchResult && typeof fetchResult.then === "function") {
        // A confirmation covers one successful add. If the add fails, hand it back so the customer can retry.
        return fetchResult.then(
          function (r) { if (r && r.ok === false) guardAddFailed(); else guardAfterSuccess(); return r; },
          function (e) { guardAddFailed(); throw e; }
        );
      }
      return fetchResult;
    };
  })();

  // XHR prototype patch — patches XMLHttpRequest.prototype so it applies even
  // when Simple Bundles captured `var XHR = XMLHttpRequest` before this script
  // ran. Prototype mutations propagate to all instances regardless of when the
  // constructor reference was saved. Two intercept points:
  // 1. /cart/add.js POST: inject H2H line-item properties into the first item.
  // 2. /cart/update.js POST: merge H2H data into Simple Bundles' T&Cs attribute
  //    write — without this, SB's call REPLACES all cart attributes, wiping ours.
  (function () {
    var origOpen = XMLHttpRequest.prototype.open;
    var origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      this._h2hXhrMethod = String(method || "");
      this._h2hXhrUrl = String(url || "");
      return origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function (body) {
      // Guarded product: reject the add unless the widget confirmed (one add per confirmation).
      // The request is redirected to a URL that 404s, so the calling app sees an ordinary
      // failed request instead of hanging.
      var guardedAddXhr = false;
      try {
        if (h2hGuarded && String(this._h2hXhrMethod).toUpperCase() === "POST" &&
            String(this._h2hXhrUrl).indexOf("/cart/add") !== -1 && guardTouchesProduct(body)) {
          var wrongSize = false;
          if (!(h2hSharedProps && !h2hSharedPropsInjected) || (wrongSize = guardWrongSize(body))) {
            if (wrongSize) { if (h2hOnWrongSizeAdd) h2hOnWrongSizeAdd(); } else { guardOnBlocked(); }
            try { origOpen.call(this, "GET", "/__h2h_guard_blocked__", true); } catch (_) {}
            return origSend.call(this, null);
          }
          guardedAddXhr = true;
        }
      } catch (_) {}
      if (guardedAddXhr) {
        var guardXhr = this;
        this.addEventListener("loadend", function () {
          if (guardXhr.status >= 200 && guardXhr.status < 300) guardAfterSuccess(); else guardAddFailed();
        });
      }
      if (this._h2hXhrMethod.toUpperCase() === "POST" && typeof body === "string" && body) {
        var url = this._h2hXhrUrl;
        try {
          var parsed = JSON.parse(body);
          if (h2hSharedProps && !h2hSharedPropsInjected && url.indexOf("/cart/add") !== -1) {
            if (parsed.items && Array.isArray(parsed.items) && parsed.items.length > 0) {
              parsed.items[0].properties = Object.assign({}, parsed.items[0].properties || {}, h2hSharedProps);
            } else if (parsed.id) {
              parsed.properties = Object.assign({}, parsed.properties || {}, h2hSharedProps);
            }
            h2hSharedPropsInjected = true;
            body = JSON.stringify(parsed);
          }
          if (h2hSharedProps && h2hBundlePage && url.indexOf("/cart/update") !== -1 && parsed.attributes) {
            parsed.attributes = Object.assign({}, parsed.attributes, h2hSharedProps);
            body = JSON.stringify(parsed);
          }
        } catch (_) {}
      }
      return origSend.call(this, body);
    };
  })();

  // ── Utilities ────────────────────────────────────────────────────────────────
  function $(sel, root) {
    try { return (root || document).querySelector(sel); } catch (_) { return null; }
  }
  function $all(sel, root) {
    try { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
    catch (_) { return []; }
  }

  // ── Guard helpers (see "Guarded products" above) ────────────────────────────
  function guardReadVariantIds() {
    var ids = {};
    var found = false;
    try {
      var vs = window.ShopifyAnalytics && window.ShopifyAnalytics.meta &&
               window.ShopifyAnalytics.meta.product && window.ShopifyAnalytics.meta.product.variants;
      if (vs && vs.length) {
        for (var i = 0; i < vs.length; i++) {
          if (vs[i] && vs[i].id != null) { ids[String(vs[i].id)] = true; found = true; }
        }
      }
    } catch (_) {}
    try {
      // The main product form's variant input (Dawn marks it .product-variant-id). Only fall back to
      // any /cart/add form's id when analytics gave us nothing, so "you may also like" forms stay out.
      $all(found ? ".product-variant-id" : 'section[id^="MainProduct-"] form[action^="/cart/add"] [name="id"], .product-variant-id').forEach(function (el) {
        if (el.value) { ids[String(el.value).trim()] = true; found = true; }
      });
    } catch (_) {}
    return found ? ids : null;
  }

  // Variant ids a /cart/add payload is adding, or null when the payload can't be read.
  function guardAddIds(body) {
    var out = [];
    var collect = function (p) {
      p.forEach(function (v, k) {
        if (k === "id" || /^items\[\d+\]\[id\]$/.test(k)) out.push(String(v));
      });
    };
    try {
      if (body == null) return null;
      if (typeof body === "string") {
        var s = body.replace(/^\s+/, "");
        if (s.charAt(0) === "{" || s.charAt(0) === "[") {
          var j = JSON.parse(s);
          var arr = Array.isArray(j) ? j : (j && Array.isArray(j.items) ? j.items : (j ? [j] : []));
          arr.forEach(function (it) { if (it && it.id != null) out.push(String(it.id)); });
        } else {
          collect(new URLSearchParams(s));
        }
      } else if (typeof FormData !== "undefined" && body instanceof FormData) {
        collect(body);
      } else if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
        collect(body);
      } else {
        return null;
      }
    } catch (_) { return null; }
    return out;
  }

  // True when the payload adds the guarded product. Unreadable payload or unknown
  // variant list → assume it does (fail-closed).
  function guardTouchesProduct(body) {
    var ids = guardAddIds(body);
    if (ids === null || !h2hGuardVariantIds) return true;
    for (var i = 0; i < ids.length; i++) { if (h2hGuardVariantIds[ids[i]]) return true; }
    return false;
  }

  // A refused /cart/add, shaped like Shopify's own error so themes show it as a failed add.
  function guardRejectFetch(message, description) {
    try {
      return Promise.resolve(new Response(
        JSON.stringify({ status: 422, message: message, description: description }),
        { status: 422, headers: { "Content-Type": "application/json" } }
      ));
    } catch (_) {
      return Promise.reject(new Error(message));
    }
  }

  // Size labels compared the way the widget does: case and spacing ignored, and a label read
  // twice by a swatch app ("MM", "3XS3XS") counts once.
  function h2hSizeKey(s) {
    var t = String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
    var half = t.length % 2 === 0 ? t.slice(0, t.length / 2) : "";
    return half && half + half === t ? half : t;
  }

  // Variant ids of this product whose options include the size, from Shopify's own product
  // data. Null when it can't be told (then only the size checks in mount() apply).
  function variantIdsForSize(size) {
    try {
      var want = h2hSizeKey(size);
      var vs = window.ShopifyAnalytics && window.ShopifyAnalytics.meta &&
               window.ShopifyAnalytics.meta.product && window.ShopifyAnalytics.meta.product.variants;
      if (!want || !vs || !vs.length) return null;
      var out = {};
      var n = 0;
      for (var i = 0; i < vs.length; i++) {
        var parts = String((vs[i] && vs[i].public_title) || "").split(" / ");
        for (var p = 0; p < parts.length; p++) {
          if (h2hSizeKey(parts[p]) === want && vs[i].id != null) { out[String(vs[i].id)] = true; n++; break; }
        }
      }
      return n ? out : null;
    } catch (_) { return null; }
  }

  // True when this add is for the guarded product in a size other than the reserved one.
  function guardWrongSize(body) {
    if (!h2hReservedVariantIds) return false;
    var ids = guardAddIds(body);
    if (!ids) return false;
    for (var i = 0; i < ids.length; i++) {
      if (h2hGuardVariantIds && !h2hGuardVariantIds[ids[i]]) continue; // another product in the same add
      if (!h2hReservedVariantIds[ids[i]]) return true;
    }
    return false;
  }

  // True when this cart form adds the guarded product (other forms on the page, e.g.
  // "you may also like", are left alone).
  function guardFormTouchesProduct(form) {
    if (!form) return false;
    var idEl = form.querySelector('[name="id"]');
    var v = idEl && idEl.value ? String(idEl.value).trim() : "";
    if (!v || !h2hGuardVariantIds) return true;
    return !!h2hGuardVariantIds[v];
  }

  function guardForms() {
    return $all('form[action^="/cart/add"]').filter(guardFormTouchesProduct);
  }

  function guardButtons() {
    var out = [];
    guardForms().forEach(function (f) {
      $all('button, input[type="submit"]', f).forEach(function (b) {
        var t = (b.getAttribute("type") || "submit").toLowerCase();
        if (t === "submit" || b.getAttribute("name") === "add") out.push(b);
      });
    });
    return out;
  }

  // A confirmation is usable until it has been spent on one successful add.
  function guardConfirmed() { return !!(h2hSharedProps && !h2hSharedPropsInjected); }
  // …and spent once that add has gone through.
  function guardConsumed() { return !!(h2hSharedProps && h2hSharedPropsInjected); }

  function guardLockAll(label) {
    if (label) h2hGuardLabel = label;
    guardButtons().forEach(function (b) {
      if (!b.disabled) b.disabled = true;
      var node = getAtcLabelNode(b);
      if (node && b.tagName !== "INPUT" && (node.textContent || "").trim() !== h2hGuardLabel) node.textContent = h2hGuardLabel;
    });
  }

  function guardUnlockAll() {
    guardButtons().forEach(function (b) {
      b.disabled = false;
      var node = getAtcLabelNode(b);
      if (node && b.tagName !== "INPUT") node.textContent = originalAtcLabel || "Add to cart";
    });
  }

  function guardClearNotice() {
    try {
      var el = document.getElementById("h2h-guard-notice");
      if (el && el.parentNode) el.parentNode.removeChild(el);
    } catch (_) {}
  }

  function guardShowNotice(msg, withReload) {
    try {
      var forms = guardForms();
      if (!forms.length) return;
      var el = document.getElementById("h2h-guard-notice");
      var fresh = !el;
      if (fresh) el = document.createElement("div");
      el.id = "h2h-guard-notice";
      el.setAttribute("role", "alert");
      el.style.cssText = "margin:0 0 12px;padding:10px 12px;border:2px solid #f59e0b;background:#fffbeb;color:#92400e;border-radius:6px;font-size:14px;line-height:1.4;";
      el.textContent = msg + " ";
      if (withReload) {
        var a = document.createElement("a");
        a.href = "#";
        a.textContent = "Reload page";
        a.style.cssText = "color:#92400e;font-weight:700;text-decoration:underline;";
        a.addEventListener("click", function (ev) { ev.preventDefault(); window.location.reload(); });
        el.appendChild(a);
      }
      if (fresh) {
        var anchor = forms[0].closest("product-form") || forms[0];
        if (anchor.parentNode) anchor.parentNode.insertBefore(el, anchor);
      }
    } catch (_) {}
  }

  // Something tried to add the guarded product without a valid confirmation.
  function guardOnBlocked() {
    if (guardConsumed()) {
      // The confirmation was already spent on an item that is now in the cart.
      guardLockAll("Added to cart");
      guardShowNotice("This is already in your cart. To order for another player, reload this page and enter that player's details.", true);
      return;
    }
    guardLockAll(h2hGuardResponded ? "Select jersey number first" : "Loading jersey allocator…");
    guardShowNotice(
      h2hGuardResponded
        ? "Please complete the jersey allocator above before adding to your cart."
        : "The jersey allocator is still loading. Please wait a moment and try again.",
      false
    );
  }

  // The one confirmed add succeeded: lock again so the next item needs its own confirmation.
  function guardAfterSuccess() {
    if (!h2hGuarded) return;
    guardLockAll("Added to cart");
    guardShowNotice("Added to your cart. To order for another player, reload this page and enter that player's details.", true);
  }

  // The confirmed add failed (network, Shopify error): give the confirmation back so they can retry.
  function guardAddFailed() {
    if (!h2hGuarded) return;
    h2hSharedPropsInjected = false;
    if (h2hSharedProps) { guardClearNotice(); guardUnlockAll(); }
  }

  // Keeps the guarded button locked whatever other apps do to it.
  function guardEnforce() {
    if (!h2hGuarded) return;
    if (guardConfirmed()) return; // confirmed and unspent: the normal widget handlers own the button
    guardLockAll();
  }

  function guardInit(productId) {
    if (h2hGuarded) return;
    var handleMatch = window.location.pathname.match(/\/products\/([^\/?#]+)/);
    var handle = handleMatch ? handleMatch[1].toLowerCase() : "";
    var hit = (productId && GUARDED_PRODUCT_IDS[String(productId)]) || (handle && GUARDED_PRODUCT_HANDLES[handle]);
    if (!hit) return;
    h2hGuarded = true;
    h2hGuardVariantIds = guardReadVariantIds();
    try { snapshotOriginalAtcLabel(document); } catch (_) {}
    guardLockAll("Loading jersey allocator…");
    // Re-assert the lock whenever anything touches the page (Section Rendering, other apps)
    // and on a slow timer as a backstop.
    try {
      var root = document.querySelector('section[id^="MainProduct-"]') || document.querySelector("main") || document.body;
      new MutationObserver(function () { guardEnforce(); }).observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ["disabled", "class", "style"] });
    } catch (_) {}
    setInterval(guardEnforce, 500);
    // Capture-phase click / submit blocks fire before Simple Bundles or Dawn handlers.
    document.addEventListener("click", function (e) {
      if (!h2hGuarded || guardConfirmed()) return;
      var btn = e.target && e.target.closest ? e.target.closest('form[action^="/cart/add"] button, form[action^="/cart/add"] input[type="submit"]') : null;
      if (!btn || !guardFormTouchesProduct(btn.closest("form"))) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      guardOnBlocked();
    }, true);
    document.addEventListener("submit", function (e) {
      var f = e && e.target;
      if (!h2hGuarded || guardConfirmed() || !f || !f.action || String(f.action).indexOf("/cart/add") === -1) return;
      if (!guardFormTouchesProduct(f)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      guardOnBlocked();
    }, true);
    // If the allocator never answers, say so instead of leaving a dead button.
    setTimeout(function () {
      if (h2hGuardResponded) return;
      guardShowNotice("The jersey allocator didn't load. Please reload the page. If it keeps happening, try a different browser or connection, or contact your club.", true);
    }, GUARD_LOAD_TIMEOUT_MS);
  }

  // The iframe answered: from here the normal widget flow decides when the button unlocks.
  function guardMarkResponded() {
    if (!h2hGuarded) return;
    h2hGuardResponded = true;
    // Don't overwrite the "pack added" state if the iframe re-announces itself after an add.
    if (!guardConsumed()) {
      h2hGuardLabel = "Select jersey number first";
      guardClearNotice();
    }
    guardEnforce();
  }

  // ── Product page detection ───────────────────────────────────────────────────
  function isProductPage() {
    return window.location.pathname.indexOf("/products/") !== -1;
  }

  // Try multiple Shopify-standard locations for the product ID.
  // Shopify guarantees ShopifyAnalytics.meta.product.id on all product pages;
  // the fallbacks cover edge cases (headless, older themes, page caching).
  function getShopifyProductId() {
    try {
      var id = window.ShopifyAnalytics &&
               window.ShopifyAnalytics.meta &&
               window.ShopifyAnalytics.meta.product &&
               window.ShopifyAnalytics.meta.product.id;
      if (id) return String(id);
    } catch (_) {}

    try {
      // Dawn product form carries data-product-id on the form element itself
      var form = $('form[action^="/cart/add"]');
      if (form) {
        var attr = form.getAttribute("data-product-id") ||
                   form.getAttribute("data-productid");
        if (attr) return attr.trim();
      }
    } catch (_) {}

    try {
      // Shopify __st analytics script (Dawn 9+)
      var stEl = document.getElementById("__st");
      if (stEl) {
        var stData = JSON.parse(stEl.textContent || "{}");
        if (stData.pid) return String(stData.pid);
      }
    } catch (_) {}

    return "";
  }

  // ── Variant / size reading ───────────────────────────────────────────────────
  function findProductScope(host) {
    return host.closest('section[id^="MainProduct-"]') ||
           host.closest("main") ||
           document;
  }

  function findSelectedVariantId(scope) {
    var input = $(".product-variant-id:not([disabled])", scope) ||
                $(".product-variant-id", scope);
    if (input && input.value) return String(input.value).trim();
    var fallback = $('form[action^="/cart/add"] input[name="id"]', scope);
    return fallback && fallback.value ? String(fallback.value).trim() : "";
  }

  // Visible text of a swatch label without the swatch app's hover-tooltip copy. Globo started
  // rendering <span class="attr-title-hover">M</span>M (~23 Oct 2026), so textContent read "MM"
  // and the widget found no stock in a size called "MM" (Wolves, every size).
  function swatchLabelText(el) {
    var clone = el.cloneNode(true);
    var extras = clone.querySelectorAll(".attr-title-hover, .visually-hidden");
    for (var i = 0; i < extras.length; i++) extras[i].parentNode.removeChild(extras[i]);
    return (clone.textContent || "").trim();
  }

  function findSelectedSizeValue(scope, bundleJersProp) {
    // 0) Simple Bundles: use the explicitly configured property name
    if (bundleJersProp) {
      var bSel = $('select[name="properties[' + bundleJersProp + ']"]', scope);
      if (bSel) return (bSel.value || "").trim();
      return ""; // configured but select not found — size stays empty (visible in widget)
    }

    // 1) Dawn variant-selects dropdowns
    var variantSelects = $("variant-selects", scope);
    if (variantSelects) {
      var selects = $all("select", variantSelects);
      for (var i = 0; i < selects.length; i++) {
        var sel = selects[i];
        var name = (sel.getAttribute("name") || "").toLowerCase();
        if (name.indexOf("size") !== -1) return (sel.value || "").trim();
      }
      if (selects[0] && selects[0].value) return (selects[0].value || "").trim();
      // Newer Dawn: variant-selects holds radio pills instead of a <select>
      var vsFieldsets = $all("fieldset", variantSelects);
      for (var v = 0; v < vsFieldsets.length; v++) {
        var vsLegend = $("legend", vsFieldsets[v]);
        if ((vsLegend && vsLegend.textContent ? vsLegend.textContent : "").toLowerCase().indexOf("size") !== -1) {
          var vsChecked = $('input[type="radio"]:checked', vsFieldsets[v]);
          if (vsChecked && vsChecked.value) return (vsChecked.value || "").trim();
        }
      }
      var vsAnyChecked = $('input[type="radio"]:checked', variantSelects);
      if (vsAnyChecked && vsAnyChecked.value) return (vsAnyChecked.value || "").trim();
    }

    // 2) Dawn variant-radios (native size pills)
    var variantRadios = $("variant-radios", scope);
    if (variantRadios) {
      var fieldsets = $all("fieldset", variantRadios);
      for (var f = 0; f < fieldsets.length; f++) {
        var fs = fieldsets[f];
        var legend = $("legend", fs);
        var legendText = (legend && legend.textContent ? legend.textContent : "").toLowerCase();
        if (legendText.indexOf("size") !== -1) {
          var checked = $('input[type="radio"]:checked', fs);
          if (checked && checked.value) return (checked.value || "").trim();
        }
      }
      var anyChecked = $('input[type="radio"]:checked', variantRadios);
      if (anyChecked && anyChecked.value) return (anyChecked.value || "").trim();
    }

    // 3) Globo swatches: the checked radio's value is the size itself; label text is a fallback
    var checkedSwatch = $('input[id^="swatch-detail-"]:checked', scope);
    if (checkedSwatch && checkedSwatch.value) return String(checkedSwatch.value).trim();

    var globoActive =
      $('.swatch-anchor[aria-pressed="true"]', scope) ||
      $(".swatch-anchor.active", scope) ||
      $(".swatch-anchor.selected", scope) ||
      $(".swatch-anchor.is-selected", scope) ||
      $(".swatch-anchor.globo-active", scope);
    if (globoActive && swatchLabelText(globoActive)) return swatchLabelText(globoActive);

    if (checkedSwatch) {
      var lbl = $('label[for="' + checkedSwatch.id + '"]', scope);
      if (lbl && swatchLabelText(lbl)) return swatchLabelText(lbl);
    }

    // 4) Conservative fallback
    var info = $(".product__info-container", scope) || scope;
    var text = info && info.innerText ? info.innerText : "";
    var m = text.match(/Size:\s*([A-Za-z0-9]+)/);
    if (m && m[1]) return String(m[1]).trim();

    return "";
  }

  // ── Variant change messaging ─────────────────────────────────────────────────
  function scheduleSend(iframe, payload, force) {
    var key = (payload.productId || "") + "|" + (payload.variantId || "") + "|" + (payload.size || "");
    if (!force && key === lastSentKey) return;
    lastSentKey = key;
    try { iframe.contentWindow && iframe.contentWindow.postMessage(payload, "*"); } catch (_) {}
  }

  // ── ATC button helpers ───────────────────────────────────────────────────────
  function findAtcButton(scope) {
    return (
      $('button[data-h2h-atc="true"]', scope) ||
      $('button[name="add"]', scope) ||
      $('form[action^="/cart/add"] button[type="submit"]', scope) ||
      $('form[action^="/cart/add"] button[type="button"]', scope)
    );
  }

  function getAtcLabelNode(btn) {
    if (!btn) return null;
    return $("span", btn) || btn;
  }

  function snapshotOriginalAtcLabel(scope) {
    var btn = findAtcButton(scope);
    if (!btn) return;
    var node = getAtcLabelNode(btn);
    if (!node) return;
    var txt = (node.textContent || "").trim();
    if (txt && originalAtcLabel === null) originalAtcLabel = txt;
  }

  function forceAtcLabel(scope, label) {
    var btn = findAtcButton(scope);
    if (!btn) return;
    var node = getAtcLabelNode(btn);
    if (!node) return;
    if (originalAtcLabel === null) {
      var current = (node.textContent || "").trim();
      if (current) originalAtcLabel = current;
    }
    // Skip no-op writes: rewriting identical text still fires a childList mutation,
    // which would re-trigger the MutationObservers that call this in a tight loop.
    if ((node.textContent || "").trim() !== label) node.textContent = label;
    try { btn.setAttribute("aria-label", label); } catch (_) {}
  }

  function restoreAtcLabel(scope) {
    if (!originalAtcLabel) return;
    forceAtcLabel(scope, originalAtcLabel);
  }

  // Disable the ATC button so the customer must complete the widget before
  // proceeding. Works for both standard and Simple Bundles pages: a `disabled`
  // button fires no click events at all, so Simple Bundles' modal cannot open.
  function lockAtcButton(scope) {
    var btn = findAtcButton(scope);
    if (!btn) return;
    btn.disabled = true;
    forceAtcLabel(scope, "Select jersey number first");
  }

  function unlockAtcButton(scope) {
    var btn = findAtcButton(scope);
    if (!btn) return;
    btn.disabled = false;
  }

  // ── Hidden input helpers ─────────────────────────────────────────────────────
  function setHiddenInputValue(id, value) {
    var input = document.getElementById(id);
    if (!input) return;
    input.value = value;
    try {
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    } catch (_) {}
  }

  // Inject all H2H hidden inputs into the cart form (idempotent — skips if already present).
  // The `name` attributes use Shopify's `properties[_key]` convention; underscore prefix
  // hides them from customer-facing order confirmations.
  var HIDDEN_INPUTS = [
    // Standard reservation flow
    { id: "h2h_jersey_number",          name: "properties[Jersey Number]" },
    { id: "h2h_pending_allocation_id",  name: "properties[_h2h_pending_allocation_id]" },
    { id: "h2h_reserved_at",            name: "properties[_h2h_reserved_at]" },
    { id: "h2h_player_name",            name: "properties[Player Name]" },
    // Pre-order flow
    { id: "h2h_preorder_mode",          name: "properties[_h2h_preorder_mode]" },
    { id: "h2h_pref_1",                 name: "properties[_h2h_pref_1]" },
    { id: "h2h_pref_2",                 name: "properties[_h2h_pref_2]" },
    { id: "h2h_pref_3",                 name: "properties[_h2h_pref_3]" },
    { id: "h2h_any_number",             name: "properties[_h2h_any_number]" },
    { id: "h2h_claimed_current",        name: "properties[_h2h_claimed_current]" },
    { id: "h2h_first_name_preorder",    name: "properties[_h2h_first_name_preorder]" },
    { id: "h2h_last_name_preorder",     name: "properties[_h2h_last_name_preorder]" },
    { id: "h2h_yob_preorder",           name: "properties[_h2h_yob_preorder]" },
    { id: "h2h_age_group_preorder",     name: "properties[_h2h_age_group_preorder]" },
    { id: "h2h_club_id_preorder",       name: "properties[_h2h_club_id_preorder]" },
    { id: "h2h_size_preorder",          name: "properties[_h2h_size_preorder]" },
    { id: "h2h_jersey_name_preorder",   name: "properties[_h2h_jersey_name]" },
    // Pre-allocated flow
    { id: "h2h_prealloc_request_id",   name: "properties[_h2h_preorder_request_id]" },
    { id: "h2h_prealloc_jersey_number", name: "properties[_h2h_prealloc_jersey_number]" },
    { id: "h2h_prealloc_jersey_name",  name: "properties[_h2h_prealloc_jersey_name]" },
  ];

  function injectHiddenInputs(form) {
    HIDDEN_INPUTS.forEach(function (spec) {
      if (document.getElementById(spec.id)) return; // already present
      var el = document.createElement("input");
      el.type = "hidden";
      el.id = spec.id;
      el.name = spec.name;
      el.value = "";
      form.appendChild(el);
    });
  }

  // ── Main mount ───────────────────────────────────────────────────────────────
  function mount(productId) {
    // Scope form lookup to the main product section to avoid matching "You may
    // also like" / featured-product ATC forms elsewhere on the page.
    var mainSection =
      document.querySelector('section[id^="MainProduct-"]') ||
      document.querySelector('[id^="MainProduct-"]') ||
      document.querySelector("main");
    var form = mainSection
      ? $('form[action^="/cart/add"]', mainSection)
      : $('form[action^="/cart/add"]');
    if (!form) return;

    // Avoid double-mounting (e.g. page cached in BFCache or SPA navigation)
    if (document.getElementById("h2h-widget-host")) return;

    // Create the widget container.
    var host = document.createElement("div");
    host.id = "h2h-widget-host";
    host.setAttribute("data-h2h-widget", "true");
    host.setAttribute("data-product-id", String(productId));
    // No margin until the widget confirms an H2H club mapping and reveals itself.

    // Inject hidden inputs into the form first (must stay inside the form for cart submission).
    injectHiddenInputs(form);

    // Find the best visual insertion point.
    // Dawn structure: variant-radios/variant-selects → [widget goes here] → product-form (ATC btn)
    // We walk up from the form to find variant pickers in the same product-info container,
    // then insert after the last one. Falls back to before the ATC button inside the form.
    var inserted = false;
    var searchRoot =
      form.closest("product-info") ||
      (form.closest("product-form") ? form.closest("product-form").parentElement : null) ||
      form.parentElement;

    if (searchRoot) {
      // Preferred: insert before the product-form web component.
      // In Dawn, the DOM order inside product-info is:
      //   variant-radios → [stock count] → product-form → ATC button
      // Inserting before product-form keeps the stock count above the widget.
      var productFormEl = $("product-form", searchRoot);
      if (productFormEl && productFormEl.parentNode) {
        productFormEl.parentNode.insertBefore(host, productFormEl);
        inserted = true;
      }

      // Fallback: after the last variant picker (themes without product-form web component)
      if (!inserted) {
        var variantEls = $all("variant-radios, variant-selects", searchRoot);
        var lastVariant = variantEls.length ? variantEls[variantEls.length - 1] : null;
        if (lastVariant && lastVariant.parentNode) {
          var afterVariant = lastVariant.nextSibling;
          if (afterVariant) {
            lastVariant.parentNode.insertBefore(host, afterVariant);
          } else {
            lastVariant.parentNode.appendChild(host);
          }
          inserted = true;
        }
      }
    }

    // Simple Bundles: insert after the last properties[] select (bundle component dropdowns)
    if (!inserted) {
      var bundleSelects = $all('select[name^="properties["]', searchRoot || form);
      if (bundleSelects.length > 0) {
        var lastBundleSel = bundleSelects[bundleSelects.length - 1];
        var selWrapper = lastBundleSel.parentElement;
        if (selWrapper && selWrapper.parentNode) {
          if (selWrapper.nextSibling) {
            selWrapper.parentNode.insertBefore(host, selWrapper.nextSibling);
          } else {
            selWrapper.parentNode.appendChild(host);
          }
          inserted = true;
        }
      }
    }

    if (!inserted) {
      // Fallback: before product-form web component (searched from form upward)
      var productFormElFallback = form.closest("product-form");
      if (productFormElFallback && productFormElFallback.parentNode) {
        productFormElFallback.parentNode.insertBefore(host, productFormElFallback);
        inserted = true;
      }
    }

    if (!inserted) {
      // Last resort: inside the form, before the ATC button
      var atcBtn =
        $('button[name="add"][type="submit"]', form) ||
        $('button[type="submit"]', form);
      if (atcBtn) {
        form.insertBefore(host, atcBtn);
      } else {
        form.appendChild(host);
      }
    }

    var scope = findProductScope(host);
    snapshotOriginalAtcLabel(scope);
    // Do NOT lock the ATC button here. We don't yet know whether this product
    // has an H2H club mapping. Locking immediately causes every product page to
    // show "Select jersey number first" until the iframe confirms otherwise.
    // The button is locked only after h2h:clubConfirmed fires (see handler below).
    // The submit event listener provides the hard safety net on H2H products.

    // Tracks the last confirmed reservation so it can be re-applied if Dawn's
    // Section Rendering API recreates the product form (destroying our injected inputs).
    var lastReservation = null;
    var lastPreorder = null;
    var lastPreallocated = null;
    var lastUnmatched = null;
    var bundleJerseyProperty = null;
    var cartSnapshotKeys = null; // cart item keys at the moment H2H data was confirmed

    // Snapshot the cart when the widget confirms (before Add to Cart), so the bundle post-add
    // watcher can tell which line Simple Bundles just added. Without it, a pack already in the
    // cart (e.g. a second player's) could be taken for the new one and get these details.
    function takeCartSnapshot() {
      try {
        fetch("/cart.js", { credentials: "same-origin" })
          .then(function (r) { return r.json(); })
          .then(function (c) {
            cartSnapshotKeys = {};
            ((c && c.items) || []).forEach(function (item) { cartSnapshotKeys[item.key] = true; });
          }).catch(function () { cartSnapshotKeys = {}; });
      } catch (_) {}
    }

    // A reserved number (stock or made-to-order) is held in ONE size. If the size on the page
    // changes before Add to Cart, the reservation no longer matches what would be bought: drop it
    // (Add to Cart locks again) and tell the widget, which releases the hold and asks for a number
    // in the new size. A pre-allocated number doesn't depend on size, so Add to Cart stays open
    // and the widget just re-saves the record in the new size. Once the item is in the cart it
    // is left alone: that cart line already has the size the number was held in.
    function checkConfirmationSize(size) {
      if (!size || h2hSharedPropsInjected) return;
      if (lastReservation) {
        if (lastReservation.size && h2hSizeKey(size) !== h2hSizeKey(lastReservation.size)) dropReservationForSizeChange(size);
        return;
      }
      if (lastPreallocated && lastPreallocated.size && h2hSizeKey(size) !== h2hSizeKey(lastPreallocated.size)) {
        var previous = lastPreallocated.size;
        lastPreallocated.size = size;
        tellWidgetSizeChanged("preallocated", size, previous);
      }
    }

    function tellWidgetSizeChanged(kind, size, previousSize) {
      try {
        iframe.contentWindow && iframe.contentWindow.postMessage(
          { type: "h2h:confirmedSizeChanged", kind: kind, size: size || "", previousSize: previousSize || "" }, "*"
        );
      } catch (_) {}
    }

    function dropReservationForSizeChange(newSize) {
      if (!lastReservation) return;
      var previousSize = lastReservation.size || "";
      lastReservation = null;
      h2hSharedProps = null;
      h2hSharedPropsInjected = false;
      h2hReservedVariantIds = null;
      ["h2h_jersey_number", "h2h_pending_allocation_id", "h2h_reserved_at", "h2h_player_name"].forEach(function (id) {
        setHiddenInputValue(id, "");
      });
      lockAtcButton(scope);
      if (h2hGuarded) guardLockAll("Select jersey number first");
      guardShowNotice("You changed the size after choosing your number. A number is held in one size only, so please choose your number again for the new size in the jersey allocator above.", false);
      tellWidgetSizeChanged("reservation", newSize, previousSize);
    }
    h2hOnWrongSizeAdd = function () { dropReservationForSizeChange(findSelectedSizeValue(scope, bundleJerseyProperty)); };

    // Re-injects hidden inputs into the CURRENT form if they were destroyed
    // (e.g. Dawn section rendering replaces product-form innerHTML on variant change).
    function ensureInputsInCurrentForm() {
      if (document.getElementById("h2h_jersey_number")) return; // still there
      var cur = mainSection
        ? $('form[action^="/cart/add"]', mainSection)
        : $('form[action^="/cart/add"]');
      if (cur) injectHiddenInputs(cur);
    }

    // Builds the H2H properties object from whichever last* state is active.
    function buildH2hProperties() {
      if (lastReservation) {
        return {
          "Jersey Number": String(lastReservation.jerseyNumber),
          "_h2h_pending_allocation_id": String(lastReservation.pendingId),
          "_h2h_reserved_at": lastReservation.reservedAt,
          "Player Name": String(lastReservation.playerName || ""),
        };
      }
      if (lastPreallocated) {
        return {
          "_h2h_preorder_request_id": String(lastPreallocated.preorderRequestId),
          "_h2h_prealloc_jersey_number": String(lastPreallocated.jerseyNumber),
          "_h2h_prealloc_jersey_name": String(lastPreallocated.jerseyName || ""),
        };
      }
      if (lastUnmatched) {
        return {
          "_h2h_preorder_request_id": String(lastUnmatched.preorderRequestId),
          "_h2h_prealloc_jersey_number": "TBC",
          "_h2h_prealloc_jersey_name": String(lastUnmatched.lastName || ""),
        };
      }
      if (lastPreorder) {
        return {
          "_h2h_preorder_mode": "true",
          "_h2h_pref_1": lastPreorder.pref1 != null ? String(lastPreorder.pref1) : "",
          "_h2h_pref_2": lastPreorder.pref2 != null ? String(lastPreorder.pref2) : "",
          "_h2h_pref_3": lastPreorder.pref3 != null ? String(lastPreorder.pref3) : "",
          "_h2h_any_number": lastPreorder.anyNumber ? "true" : "false",
          "_h2h_claimed_current": lastPreorder.claimedCurrent != null ? String(lastPreorder.claimedCurrent) : "",
          "_h2h_first_name": String(lastPreorder.firstName || ""),
          "_h2h_last_name": String(lastPreorder.lastName || ""),
          "_h2h_yob": lastPreorder.yob != null ? String(lastPreorder.yob) : "",
          "_h2h_age_group": String(lastPreorder.ageGroup || ""),
          "_h2h_club_id": String(lastPreorder.clubId || ""),
          "_h2h_size": String(lastPreorder.size || ""),
          "_h2h_gender": String(lastPreorder.gender || ""),
          "_h2h_jersey_name": String(lastPreorder.jerseyName || ""),
        };
      }
      return null;
    }

    // After the customer clicks ATC on a Simple Bundles page, polls /cart.js
    // until the bundle parent appears (new item with non-empty properties), then
    // merges H2H data into its existing line-item properties via /cart/change.js.
    // Runs entirely after Simple Bundles has finished all its own cart operations,
    // so it can't be overwritten. Belt-and-suspenders alongside the XHR/fetch patches.
    function startBundlePostAddWatcher() {
      var snapshot = cartSnapshotKeys || {};
      var start = Date.now();
      (function poll() {
        if (Date.now() - start > 25000) return;
        setTimeout(function () {
          fetch("/cart.js", { credentials: "same-origin" })
            .then(function (r) { return r.json(); })
            .then(function (cart) {
              var items = (cart && cart.items) || [];
              var bundleParent = null;
              for (var i = 0; i < items.length; i++) {
                var item = items[i];
                if (!snapshot[item.key] && Object.keys(item.properties || {}).length > 0) {
                  bundleParent = item;
                  break;
                }
              }
              if (bundleParent && h2hSharedProps) {
                fetch("/cart/change.js", {
                  method: "POST", credentials: "same-origin",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    id: bundleParent.key,
                    quantity: bundleParent.quantity,
                    properties: Object.assign({}, bundleParent.properties, h2hSharedProps),
                  }),
                }).catch(function () {});
              } else {
                poll();
              }
            })
            .catch(function () { poll(); });
        }, 100);
      })();
    }

    // Intercepts the Add-to-Cart button click to write reservation properties
    // directly into a /cart/add.js JSON request. This bypasses Dawn's FormData
    // form-submit path entirely — the hidden-inputs approach is unreliable when
    // Dawn's Section Rendering destroys and recreates the product form between
    // reservation and submission.
    function setupAtcClickHandler() {
      var atcBtn = findAtcButton(scope);
      if (!atcBtn || atcBtn.getAttribute("data-h2h-atc-click")) return;
      atcBtn.setAttribute("data-h2h-atc-click", "true");

      atcBtn.addEventListener("click", function (e) {
        if (!lastReservation && !lastPreorder && !lastPreallocated && !lastUnmatched) return; // nothing set → let Dawn handle normally

        // Size changed since the number was reserved: drop it and stop this add.
        checkConfirmationSize(findSelectedSizeValue(scope, bundleJerseyProperty));
        if (!lastReservation && !lastPreorder && !lastPreallocated && !lastUnmatched) {
          e.preventDefault();
          e.stopImmediatePropagation();
          return;
        }

        // Simple Bundles pages: let the click propagate so their modal opens,
        // then start the post-add watcher to merge H2H props after the bundle lands.
        if (bundleJerseyProperty) {
          if (h2hSharedProps) startBundlePostAddWatcher();
          return;
        }

        var variantId = findSelectedVariantId(scope);
        if (!variantId) return; // no variant selected → let Dawn handle

        e.preventDefault();

        var btn = e.currentTarget;
        btn.setAttribute("aria-disabled", "true");
        var labelNode = getAtcLabelNode(btn);
        var savedLabel = labelNode ? (labelNode.textContent || "").trim() : "";
        if (labelNode) labelNode.textContent = "Adding…";

        var properties = buildH2hProperties() || {};

        fetch("/cart/add.js", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            id: Number(variantId),
            quantity: 1,
            properties: properties,
          }),
        })
          .then(function (r) { return r.json(); })
          .then(function (resp) {
            if (resp && resp.status && Number(resp.status) >= 400) {
              btn.removeAttribute("aria-disabled");
              if (labelNode && savedLabel) labelNode.textContent = savedLabel;
              return;
            }
            window.location.href = "/cart";
          })
          .catch(function () {
            btn.removeAttribute("aria-disabled");
            if (labelNode && savedLabel) labelNode.textContent = savedLabel;
          });
      }, true); // capture phase — fires before Dawn's submit handler
    }

    // Create the iframe. Start invisible — it becomes visible on the first
    // h2h:resize event with a meaningful height (only fires when a club mapping
    // is found and the widget renders real content). This means non-H2H product
    // pages silently show nothing.
    var iframe = document.createElement("iframe");
    iframe.src = baseUrl + "/embed/widget-demo?productId=" + encodeURIComponent(String(productId));
    iframe.style.width = "100%";
    iframe.style.border = "0";
    iframe.style.height = "0";
    iframe.style.overflow = "hidden";
    iframe.style.opacity = "0";
    iframe.style.transition = "opacity 0.2s";
    // Guarded products load the allocator immediately (a lazy iframe only starts loading once the
    // browser decides it is near the viewport, which left Add to Cart unlocked in the meantime).
    iframe.setAttribute("loading", h2hGuarded ? "eager" : "lazy");
    host.appendChild(iframe);

    // ── Variant state broadcasting ──────────────────────────────────────────
    function sendVariantState(force) {
      var size = findSelectedSizeValue(scope, bundleJerseyProperty);
      var variantId = findSelectedVariantId(scope);
      checkConfirmationSize(size);
      scheduleSend(
        iframe,
        { type: "h2h:variantChanged", productId: String(productId), size: size, variantId: variantId },
        force
      );
      snapshotOriginalAtcLabel(scope);
    }

    iframe.addEventListener("load", function () { sendVariantState(); });
    setupAtcClickHandler();

    scope.addEventListener("click", function (e) {
      var t = e && e.target;
      if (!t) return;
      if (
        (t.classList && t.classList.contains("swatch-anchor")) ||
        (t.closest && t.closest(".swatch-anchor")) ||
        (t.tagName === "LABEL" && (t.getAttribute("for") || "").indexOf("swatch-detail-") === 0)
      ) {
        setTimeout(sendVariantState, 0);
      }
    });

    try {
      var mo = new MutationObserver(function () {
        setTimeout(function () {
          sendVariantState();
          // Dawn's Section Rendering may have replaced product-form innerHTML,
          // destroying our hidden inputs. Re-inject and re-apply any live reservation.
          if (lastReservation && !document.getElementById("h2h_jersey_number")) {
            ensureInputsInCurrentForm();
            setHiddenInputValue("h2h_jersey_number", String(lastReservation.jerseyNumber));
            setHiddenInputValue("h2h_pending_allocation_id", String(lastReservation.pendingId));
            setHiddenInputValue("h2h_reserved_at", lastReservation.reservedAt);
            setHiddenInputValue("h2h_player_name", String(lastReservation.playerName || ""));
          }
          // Re-attach click handler if ATC button was recreated by Section Rendering
          setupAtcClickHandler();
          // Re-apply lock if the new button appeared before the customer confirmed
          if (!h2hSharedProps && (h2hBundlePage || h2hClubConfirmed)) lockAtcButton(scope);
        }, 0);
      });
      mo.observe(scope, { subtree: true, attributes: true, childList: true });
    } catch (_) {}

    scope.addEventListener("change", function () { setTimeout(sendVariantState, 0); });

    // ── Widget → Shopify messages ───────────────────────────────────────────
    window.addEventListener("message", function (event) {
      try {
        if (!event || !event.data) return;
        if (event.origin !== baseUrl) return;
        // On guarded products only browser-delivered messages count. A message forged from the
        // console (new MessageEvent("message", { origin: ... })) is not trusted and cannot unlock the button.
        if (h2hGuarded && event.isTrusted !== true) return;
        var data = event.data;

        if (data.type === "h2h:reservation:ready") {
          var jerseyNum = data.jerseyNumber;
          var pendingId = data.pendingAllocationId || "";

          var playerName = data.playerName || "";
          lastReservation = {
            jerseyNumber: jerseyNum,
            pendingId: pendingId,
            reservedAt: new Date().toISOString(),
            playerName: playerName,
            // The size the number was reserved in (an older widget doesn't send it: use the page's).
            size: String(data.size || "") || findSelectedSizeValue(scope, bundleJerseyProperty),
          };
          h2hReservedVariantIds = bundleJerseyProperty ? null : variantIdsForSize(lastReservation.size);
          h2hSharedProps = { "Jersey Number": String(jerseyNum), "_h2h_pending_allocation_id": String(pendingId), "_h2h_reserved_at": lastReservation.reservedAt, "Player Name": playerName };
          h2hSharedPropsInjected = false;

          // Re-inject if form was recreated by Dawn section rendering before this message arrived
          ensureInputsInCurrentForm();

          window.dispatchEvent(new CustomEvent("h2h:reservation:ready", {
            detail: { jerseyNumber: jerseyNum, pendingAllocationId: pendingId },
          }));

          setHiddenInputValue("h2h_jersey_number", String(jerseyNum));
          setHiddenInputValue("h2h_pending_allocation_id", String(pendingId));
          setHiddenInputValue("h2h_reserved_at", lastReservation.reservedAt);
          setHiddenInputValue("h2h_player_name", playerName);

          // Ensure the click-interception handler is attached to the current ATC button.
          // (The button could have been recreated since mount() ran.)
          unlockAtcButton(scope);
          setupAtcClickHandler();

          forceAtcLabel(scope, "Add to cart");
          guardClearNotice();
          // The size may have changed while the number was being reserved.
          checkConfirmationSize(findSelectedSizeValue(scope, bundleJerseyProperty));
        }

        if (data.type === "h2h:reservation:cleared") {
          lastReservation = null;
          h2hSharedProps = null;
          h2hReservedVariantIds = null;

          window.dispatchEvent(new CustomEvent("h2h:reservation:cleared"));

          setHiddenInputValue("h2h_jersey_number", "");
          setHiddenInputValue("h2h_pending_allocation_id", "");
          setHiddenInputValue("h2h_reserved_at", "");
          setHiddenInputValue("h2h_player_name", "");

          if (h2hBundlePage || h2hClubConfirmed) { lockAtcButton(scope); } else { restoreAtcLabel(scope); }
        }

        // Pre-order: customer submitted preferences — store in lastPreorder so the
        // ATC click handler can write them via /cart/add.js (same approach as reservations).
        if (data.type === "h2h:preorder:ready") {
          // The widget re-sends the same details when the size changes. Once they're in the cart,
          // that cart line keeps the size it was added in, and the re-send must not open a second add.
          if (data.resend === true && lastPreorder && h2hSharedPropsInjected) return;
          lastPreorder = {
            pref1: data.pref1, pref2: data.pref2, pref3: data.pref3,
            anyNumber: data.anyNumber,
            claimedCurrent: data.claimedCurrent,
            firstName: data.firstName, lastName: data.lastName,
            jerseyName: data.jerseyName || null,
            yob: data.yob, ageGroup: data.ageGroup,
            clubId: data.clubId, size: data.size,
            gender: data.gender,
          };
          h2hSharedProps = buildH2hProperties();
          h2hSharedPropsInjected = false;
          // Pack (Simple Bundles) pages: the post-add watcher needs to know what was already in the cart.
          if (bundleJerseyProperty) takeCartSnapshot();
          window.dispatchEvent(new CustomEvent("h2h:preorder:ready", { detail: data }));
          unlockAtcButton(scope);
          forceAtcLabel(scope, "Add to cart");
          setupAtcClickHandler();
        }

        // Pre-allocated: customer confirmed size + jersey name in widget.
        // Store details so the ATC click handler can write them to the cart.
        if (data.type === "h2h:preallocated:ready") {
          // A re-send after a size re-save must not open a second add once the item is in the cart.
          if (data.resend === true && lastPreallocated && h2hSharedPropsInjected) return;
          lastPreallocated = {
            preorderRequestId: data.preorderRequestId,
            jerseyNumber: data.jerseyNumber,
            jerseyName: data.jerseyName || "",
            size: String(data.size || "") || findSelectedSizeValue(scope, bundleJerseyProperty),
          };
          h2hSharedProps = {
            "_h2h_preorder_request_id": String(data.preorderRequestId),
            "_h2h_prealloc_jersey_number": String(data.jerseyNumber),
            "_h2h_prealloc_jersey_name": String(data.jerseyName || ""),
          };
          h2hSharedPropsInjected = false;
          // Snapshot cart NOW (before ATC click) so the bundle post-add watcher
          // can reliably identify which items are newly added by Simple Bundles.
          takeCartSnapshot();
          ensureInputsInCurrentForm();
          setHiddenInputValue("h2h_prealloc_request_id", String(data.preorderRequestId));
          setHiddenInputValue("h2h_prealloc_jersey_number", String(data.jerseyNumber));
          setHiddenInputValue("h2h_prealloc_jersey_name", String(data.jerseyName || ""));
          // Belt-and-suspenders: also write to Shopify cart attributes so the webhook
          // can find them in note_attributes if Simple Bundles uses a saved fetch reference.
          try {
            fetch("/cart/update.js", {
              method: "POST", credentials: "same-origin",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ attributes: h2hSharedProps }),
            }).catch(function () {});
          } catch (_) {}
          window.dispatchEvent(new CustomEvent("h2h:preallocated:ready", { detail: data }));
          unlockAtcButton(scope);
          forceAtcLabel(scope, "Add to cart");
          setupAtcClickHandler();
          checkConfirmationSize(findSelectedSizeValue(scope, bundleJerseyProperty));
        }

        // Pre-allocated fallback: player not found — order placed, club confirms number.
        if (data.type === "h2h:preorder:unmatched") {
          lastUnmatched = {
            preorderRequestId: data.preorderRequestId,
            lastName: data.lastName || "",
          };
          h2hSharedProps = {
            "_h2h_preorder_request_id": String(data.preorderRequestId),
            "_h2h_prealloc_jersey_number": "TBC",
            "_h2h_prealloc_jersey_name": String(data.lastName || ""),
          };
          h2hSharedPropsInjected = false;
          takeCartSnapshot();
          ensureInputsInCurrentForm();
          setHiddenInputValue("h2h_prealloc_request_id", String(data.preorderRequestId));
          setHiddenInputValue("h2h_prealloc_jersey_number", "TBC");
          setHiddenInputValue("h2h_prealloc_jersey_name", String(data.lastName || ""));
          try {
            fetch("/cart/update.js", {
              method: "POST", credentials: "same-origin",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ attributes: h2hSharedProps }),
            }).catch(function () {});
          } catch (_) {}
          window.dispatchEvent(new CustomEvent("h2h:preorder:unmatched", { detail: data }));
          unlockAtcButton(scope);
          forceAtcLabel(scope, "Add to cart");
          setupAtcClickHandler();
        }

        // Widget forwards the product mapping config (including bundle property name).
        // Re-send variant state immediately so the widget gets the correct size.
        if (data.type === "h2h:config") {
          bundleJerseyProperty = data.bundleJerseyProperty || null;
          h2hBundlePage = !!bundleJerseyProperty;
          if (h2hBundlePage) lockAtcButton(scope);
          guardMarkResponded();
          // Only pre-order clubs whose window isn't open (stock clubs always report "off").
          if (h2hGuarded && data.preorderNotOpen) {
            guardShowNotice("Pre-orders for this item aren't open right now.", false);
          }
          sendVariantState(true);
        }

        // Widget asks for current variant the moment its React app is ready to receive it
        if (data.type === "h2h:requestState") {
          sendVariantState(true);
        }

        // Widget reports real content height — used to size the iframe and to reveal it
        // (opacity 0 → 1) on the first resize with meaningful content. Non-H2H product
        // pages never get meaningful content, so their iframe stays invisible.
        // Reveal only when JerseyWidget explicitly confirms a valid club mapping.
        // This prevents the iframe appearing on any non-H2H product page.
        if (data.type === "h2h:clubConfirmed") {
          iframe.style.opacity = "1";
          host.style.marginTop = "1rem";
          h2hClubConfirmed = true;
          lockAtcButton(scope);
          guardMarkResponded();
        }

        if (data.type === "h2h:resize" && typeof data.height === "number") {
          iframe.style.height = data.height + "px";
        }
      } catch (_) {}
    });

    // Capture-phase submit listener: fires before Dawn's submit handler reads FormData.
    // Last-chance enforcement — ensures values are correct at the exact moment of
    // form submission even if the form was recreated or values were cleared.
    // Covers Simple Bundles pages where the bundle form is submitted normally.
    document.addEventListener("submit", function (e) {
      try {
        var t = e && e.target;
        if (!t || !t.action) return;
        if (String(t.action).indexOf("/cart/add") === -1) return;
        // Hard block: if this is an H2H club product and no reservation/preorder has
        // been confirmed, prevent the form from submitting regardless of button state.
        if (h2hClubConfirmed && !lastReservation && !lastPreorder && !lastPreallocated && !lastUnmatched) {
          e.preventDefault();
          e.stopImmediatePropagation();
          lockAtcButton(scope);
          return;
        }
        ensureInputsInCurrentForm();
        if (lastReservation) {
          setHiddenInputValue("h2h_jersey_number", String(lastReservation.jerseyNumber));
          setHiddenInputValue("h2h_pending_allocation_id", String(lastReservation.pendingId));
          setHiddenInputValue("h2h_reserved_at", lastReservation.reservedAt);
          setHiddenInputValue("h2h_player_name", String(lastReservation.playerName || ""));
        } else if (lastPreallocated) {
          setHiddenInputValue("h2h_prealloc_request_id", String(lastPreallocated.preorderRequestId));
          setHiddenInputValue("h2h_prealloc_jersey_number", String(lastPreallocated.jerseyNumber));
          setHiddenInputValue("h2h_prealloc_jersey_name", String(lastPreallocated.jerseyName || ""));
        } else if (lastUnmatched) {
          setHiddenInputValue("h2h_prealloc_request_id", String(lastUnmatched.preorderRequestId));
          setHiddenInputValue("h2h_prealloc_jersey_number", "TBC");
          setHiddenInputValue("h2h_prealloc_jersey_name", String(lastUnmatched.lastName || ""));
        }
      } catch (_) {}
    }, true); // capture phase: fires before event reaches form or Dawn's listener
  }

  // ── Cart watchdog ─────────────────────────────────────────────────────────
  // Removes stale H2H reservation line items from the cart after the 30-minute
  // hold has lapsed. Pre-order items are intentionally excluded (they have no
  // _h2h_reserved_at property) so they are never auto-removed.
  var H2H_RESERVATION_MINUTES = 30;

  function showExpiredCartBanner(count) {
    try {
      if (document.getElementById("h2h-expired-banner")) return;
      var banner = document.createElement("div");
      banner.id = "h2h-expired-banner";
      banner.setAttribute("role", "alert");
      banner.style.cssText =
        "position:fixed;top:0;left:0;right:0;z-index:999999;" +
        "background:#fff7ed;color:#9a3412;border-bottom:2px solid #f59e0b;" +
        "padding:10px 16px;font-family:Arial,Helvetica,sans-serif;font-size:14px;" +
        "text-align:center;";
      var msg = document.createElement("span");
      msg.textContent =
        count === 1
          ? "Your jersey number reservation expired, so we've removed it from your cart. Please go back to the product and choose your number again."
          : "Some jersey number reservations in your cart expired, so we've removed them. Please go back to the product(s) and choose your number(s) again.";
      banner.appendChild(msg);
      var closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.textContent = "Dismiss";
      closeBtn.style.cssText =
        "margin-left:10px;background:none;border:1px solid #9a3412;color:#9a3412;" +
        "padding:2px 10px;border-radius:4px;cursor:pointer;font-size:12px;";
      closeBtn.onclick = function () {
        banner.parentNode && banner.parentNode.removeChild(banner);
      };
      banner.appendChild(closeBtn);
      document.body.insertBefore(banner, document.body.firstChild);
    } catch (_) {}
  }

  function runCartWatchdog() {
    if (window.__h2hCartWatchdogStarted) return;
    window.__h2hCartWatchdogStarted = true;
    var expiryMs = H2H_RESERVATION_MINUTES * 60 * 1000;
    fetch("/cart.js", { credentials: "same-origin" })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (cart) {
        if (!cart || !Array.isArray(cart.items)) return;
        var stale = cart.items.filter(function (item) {
          var props = item.properties || {};
          var reservedAtRaw = props.h2h_reserved_at || props._h2h_reserved_at;
          if (!reservedAtRaw) return false;
          var reservedAt = Date.parse(reservedAtRaw);
          if (!isFinite(reservedAt)) return false;
          return Date.now() - reservedAt > expiryMs;
        });
        if (stale.length === 0) return;
        var removals = stale.map(function (item) {
          return fetch("/cart/change.js", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: item.key, quantity: 0 }),
          }).catch(function () {});
        });
        Promise.all(removals).then(function () { showExpiredCartBanner(stale.length); });
      })
      .catch(function () {});
  }

  // ── Init ──────────────────────────────────────────────────────────────────
  function init() {
    runCartWatchdog(); // runs on every page — cart can be stale anywhere

    if (!isProductPage()) return;

    // ShopifyAnalytics isn't available until DOMContentLoaded — by the time
    // we reach here, it should be ready. If not, retry once after a short delay.
    var productId = getShopifyProductId();
    // Guarded products lock before anything else, and don't depend on mount() succeeding.
    var pathHandle = (window.location.pathname.match(/\/products\/([^\/?#]+)/) || [])[1];
    var handleProductId = pathHandle ? GUARDED_PRODUCT_HANDLES[pathHandle.toLowerCase()] : "";
    guardInit(productId || handleProductId);
    if (!productId && handleProductId) productId = handleProductId;
    if (productId) {
      try { mount(productId); } catch (_) {}
    } else {
      setTimeout(function () {
        productId = getShopifyProductId();
        if (productId) { guardInit(productId); try { mount(productId); } catch (_) {} }
      }, 500);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
