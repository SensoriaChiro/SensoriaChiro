/* Live Google reviews for the badge, slide-out panel and rating summaries.
 * Pages are static; this script asks /api/reviews for the current rating, review count, new
 * reviews and the dates of the 12 baked-in cards, then updates the page. If anything fails,
 * the baked-in markup stays as it is. */
(function () {
  "use strict";
  var widget = document.getElementById("cbxr-widget");
  var summaries = document.querySelectorAll(".sensoria-rp-summary");
  var grid = document.querySelector(".sensoria-rp-grid-wrap .cbxr-inline-grid");
  if (!widget && !summaries.length && !grid) return;
  if (!window.fetch) return;

  var CACHE_KEY = "sensoria-reviews-v1";
  var CACHE_MS = 10 * 60 * 1000;
  var PLACE_ID = "ChIJSyx6RRBf7IgRiHHOm5zRJ1w";
  var READ_MORE_CHARS = 200;
  var PHOTO_URL = /^https:\/\/lh3\.googleusercontent\.com\/[A-Za-z0-9_\-\/=.]+$/;

  function starSvg(kind, size) {
    if (kind === "half")
      return '<svg class="cbxr-star cbxr-star-half" width="' + size + '" height="' + size + '" viewBox="0 0 24 24"><use href="#cbxr-sym-star-half"/></svg>';
    if (kind === "empty")
      return '<svg class="cbxr-star cbxr-star-empty" width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="#DAD9D6"><use href="#cbxr-sym-star-empty"/></svg>';
    return '<svg class="cbxr-star cbxr-star-full" width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="#F4B400"><use href="#cbxr-sym-star"/></svg>';
  }
  function renderStars(rating, size) {
    var halves = Math.round(Math.max(0, Math.min(5, rating)) * 2) / 2;
    var html = "";
    for (var i = 1; i <= 5; i++) html += starSvg(halves >= i ? "full" : halves >= i - 0.5 ? "half" : "empty", size);
    return html;
  }
  function esc(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function hash12(s) {
    var h1 = 0xdeadbeef ^ 0, h2 = 0x41c6ce57 ^ 0;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 2654435761);
      h2 = Math.imul(h2 ^ c, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return ((h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0")).slice(0, 12);
  }
  function relativeTime(iso, now) {
    var days = Math.max(0, Math.floor((now - Date.parse(iso)) / 86400000));
    if (days < 1) return "today";
    if (days < 2) return "yesterday";
    if (days < 7) return days + " days ago";
    if (days < 30) { var w = Math.floor(days / 7); return w === 1 ? "a week ago" : w + " weeks ago"; }
    if (days < 365) { var m = Math.floor(days / 30); return m === 1 ? "a month ago" : m + " months ago"; }
    var y = Math.floor(days / 365);
    return y === 1 ? "a year ago" : y + " years ago";
  }
  function sourceBlock() {
    return '\t\t\t<div class="cbxr-review-source">\n' +
      '\t\t\t\t<svg class="cbxr-google-icon" width="16" height="16" viewBox="0 0 48 48"><use href="#cbxr-sym-google"/></svg>\n' +
      '\t\t\t\t<span class="cbxr-source-label">Posted on</span>\n' +
      '\t\t\t\t<a href="' + esc("https://search.google.com/local/reviews?placeid=" + encodeURIComponent(PLACE_ID)) + '" class="cbxr-source-link" target="_blank" rel="noopener noreferrer">Google</a>\n' +
      '\t\t\t</div>\n\t\t</div>\n';
  }
  function renderPanelCard(r, now) {
    var author = esc(r.author);
    var photo = PHOTO_URL.test(r.photoUri || "") ? esc(r.photoUri) : "";
    var avatar = photo ? '<img class="cbxr-review-avatar" src="' + photo + '" alt="' + author + '" referrerpolicy="no-referrer" />' : "";
    var readMore = r.text.length > READ_MORE_CHARS ? '<button class="cbxr-read-more">Read more</button>' : "";
    return '<div class="cbxr-review-card" data-k="' + hash12("gbp:" + r.id) + '" data-gbp="1">\n' +
      '\t\t\t<div class="cbxr-review-header">\n\t\t\t\t\t\t\t\t\t' + avatar + '\n' +
      '\t\t\t\t<div class="cbxr-review-meta">\n' +
      '\t\t\t\t\t<strong class="cbxr-review-author">' + author + '</strong>\n' +
      '\t\t\t\t\t<span class="cbxr-review-time">' + esc(relativeTime(r.createTime, now)) + '</span>\n' +
      '\t\t\t\t</div>\n\t\t\t</div>\n' +
      '\t\t\t<div class="cbxr-review-stars">' + renderStars(r.rating, 18) + '</div>\n' +
      '\t\t\t<p class="cbxr-review-text">' + esc(r.text) + '</p>\n' +
      '\t\t\t\t\t\t' + readMore + '\n' + sourceBlock();
  }
  function renderGridCard(r) {
    var author = esc(r.author);
    var photo = PHOTO_URL.test(r.photoUri || "") ? esc(r.photoUri) : "";
    var avatar = photo ? '<img class="cbxr-review-avatar" src="' + photo + '" alt="' + author + '" referrerpolicy="no-referrer" />' : "";
    return '<div class="cbxr-review-card" data-k="' + hash12("gbp:" + r.id) + '" data-gbp="1">\n' +
      '\t\t\t<div class="cbxr-review-header">\n\t\t\t\t\t\t\t\t\t' + avatar + '\n' +
      '\t\t\t\t\t\t\t\t<div class="cbxr-review-meta">\n' +
      '\t\t\t\t\t<strong class="cbxr-review-author">' + author + '</strong>\n' +
      '\t\t\t\t</div>\n\t\t\t</div>\n' +
      '\t\t\t<div class="cbxr-review-stars">' + renderStars(r.rating, 18) + '</div>\n' +
      '\t\t\t<p class="cbxr-review-text">' + esc(r.text) + '</p>\n' +
      '\t\t\t\t\t\t' + sourceBlock();
  }
  function setText(root, sel, value) {
    var els = root.querySelectorAll(sel);
    for (var i = 0; i < els.length; i++) els[i].textContent = value;
  }
  function setHtml(root, sel, value) {
    var els = root.querySelectorAll(sel);
    for (var i = 0; i < els.length; i++) els[i].innerHTML = value;
  }
  function prependNew(container, html, ids) {
    if (!container || !html) return;
    container.insertAdjacentHTML("afterbegin", html);
  }
  function fresh(list, reviews, render, now) {
    if (!list) return;
    var html = "";
    reviews.forEach(function (r) {
      var k = hash12("gbp:" + r.id);
      if (list.querySelector('.cbxr-review-card[data-k="' + k + '"]')) return; // already there
      html += render(r, now);
    });
    if (html) list.insertAdjacentHTML("afterbegin", html);
  }

  function apply(data) {
    var now = Date.now();
    var rating = Number(data.rating), count = Number(data.count);
    var ok = isFinite(rating) && rating > 0 && rating <= 5 && isFinite(count) && count > 0;
    var ratingText = ok ? rating.toFixed(1) : "";
    if (ok) {
      if (widget) {
        setText(widget, ".cbxr-badge-rating", ratingText);
        setText(widget, ".cbxr-badge-count", count + (count === 1 ? " review" : " reviews"));
        setHtml(widget, ".cbxr-badge-stars", renderStars(rating, 22));
        setText(widget, ".cbxr-summary-number", ratingText);
        setText(widget, ".cbxr-summary-count", "(" + count + ")");
        setHtml(widget, ".cbxr-summary-stars", renderStars(rating, 18));
      }
      for (var i = 0; i < summaries.length; i++) {
        var s = summaries[i];
        setText(s, ".sensoria-rp-rating", ratingText);
        setText(s, ".sensoria-rp-count", count + " Google " + (count === 1 ? "review" : "reviews"));
        setHtml(s, ".sensoria-rp-stars", renderStars(rating, 22));
        s.setAttribute("aria-label", "Google rating " + ratingText + " from " + count + " reviews");
      }
    }
    var reviews = (data.reviews || []).filter(function (r) { return r && r.text && r.author && r.rating >= 4; });
    if (reviews.length) {
      if (widget) fresh(widget.querySelector(".cbxr-reviews-list"), reviews, renderPanelCard, now);
      fresh(grid, reviews, renderGridCard, now);
    }
    // Dates of the 12 baked-in panel cards (data-i = position in the plugin snapshot).
    var times = Array.isArray(data.staticTimes) ? data.staticTimes : [];
    var cards = document.querySelectorAll("#cbxr-widget .cbxr-review-card[data-i]");
    for (var c = 0; c < cards.length; c++) {
      var t = cards[c].querySelector(".cbxr-review-time");
      var iso = times[Number(cards[c].getAttribute("data-i"))];
      if (t) t.textContent = iso && isFinite(Date.parse(iso)) ? relativeTime(iso, now) : "";
    }
  }

  function readCache() {
    try {
      var c = JSON.parse(sessionStorage.getItem(CACHE_KEY) || "null");
      if (c && c.t && Date.now() - c.t < CACHE_MS && c.d && c.d.live) return c.d;
    } catch (e) {}
    return null;
  }
  function run() {
    var cached = readCache();
    if (cached) { try { apply(cached); } catch (e) {} return; }
    fetch("/api/reviews", { credentials: "same-origin" })
      .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .then(function (d) {
        if (!d || !d.live) return;
        try { sessionStorage.setItem(CACHE_KEY, JSON.stringify({ t: Date.now(), d: d })); } catch (e) {}
        apply(d);
      })
      .catch(function () {});
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", run);
  else run();
})();
