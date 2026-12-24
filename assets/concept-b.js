(function(){
  function esc(s){return String(s).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
  fetch('/api/reviews').then(function(r){return r.ok?r.json():null}).then(function(d){
    if(!d||!d.live)return;
    document.querySelectorAll('[data-rating]').forEach(function(e){e.textContent=Number(d.rating).toFixed(1)});
    document.querySelectorAll('[data-count]').forEach(function(e){e.textContent=d.count});
    var list=(d.reviews||[]).filter(function(r){return r.rating>=4&&r.text&&r.text.length>=60}).slice(0,3);
    if(list.length<3)return;
    document.getElementById('review-grid').innerHTML=list.map(function(r){
      var t=r.text.replace(/\s+/g,' ').trim();
      if(t.length>240)t=t.slice(0,240).replace(/\s+\S*$/,'')+'…';
      return '<figure class="review"><div class="stars" aria-label="'+r.rating+' out of 5 stars">'+'★★★★★'.slice(0,r.rating)+'</div><blockquote><p>'+esc(t)+'</p></blockquote><figcaption><span class="ava" aria-hidden="true">'+esc(r.author.charAt(0))+'</span><span><b>'+esc(r.author)+'</b><small>Google review</small></span></figcaption></figure>';
    }).join('');
  }).catch(function(){});
})();
