(function () {
  var box = document.getElementById('reviews');
  if (!box || !window.fetch) return;
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; }
  function fail() { box.innerHTML = ''; box.appendChild(el('p', 'rload', 'Reviews are taking a moment. Use the button below to read them on Google.')); }
  fetch('/api/reviews', { credentials: 'same-origin' }).then(function (r) { if (!r.ok) throw 0; return r.json(); }).then(function (d) {
    var list = (d.reviews || []).filter(function (r) { return r && r.text && r.author && r.rating >= 4; })
      .sort(function (a, b) { return Date.parse(b.createTime) - Date.parse(a.createTime); }).slice(0, 3);
    if (!d.live || !list.length) return fail();
    box.innerHTML = '';
    list.forEach(function (r) {
      var card = el('article', 'rv'), st = el('div', 'st', '\u2605'.repeat(Math.round(r.rating)));
      st.setAttribute('aria-label', r.rating + ' out of 5 stars');
      var f = el('footer', '', r.author);
      f.appendChild(el('small', '', 'Google review \u00b7 ' + new Date(r.createTime).toLocaleDateString('en-US', { month: 'long', year: 'numeric' })));
      card.appendChild(st); card.appendChild(el('p', '', r.text)); card.appendChild(f); box.appendChild(card);
    });
    var rating = Number(d.rating), count = Number(d.count);
    if (rating > 0 && count > 0) {
      document.getElementById('rating').textContent = rating.toFixed(1);
      document.getElementById('count').textContent = count + ' Google reviews';
      document.getElementById('badge').hidden = false;
    }
  }).catch(fail);
})();
