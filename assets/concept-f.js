(function(){
  fetch('/api/reviews').then(function(r){return r.ok?r.json():null}).then(function(d){
    if(!d||!d.live)return;
    var s=document.getElementById('rv-summary'),box=document.getElementById('rv-cards');
    if(d.rating&&d.count)s.textContent=Number(d.rating).toFixed(1)+' out of 5 from '+d.count+' Google reviews';
    (d.reviews||[]).slice().sort(function(a,b){return String(b.createTime).localeCompare(String(a.createTime))}).slice(0,3).forEach(function(r){
      var c=document.createElement('figure');c.className='rv';
      function add(tag,cls,text){var e=document.createElement(tag);if(cls)e.className=cls;e.textContent=text;c.appendChild(e)}
      var n=Math.round(r.rating);add('div','stars','★★★★★'.slice(0,n));c.firstChild.setAttribute('aria-label',n+' out of 5 stars');
      add('blockquote','',r.text);add('cite','',r.author);box.appendChild(c);
    });
  }).catch(function(){});
})();
