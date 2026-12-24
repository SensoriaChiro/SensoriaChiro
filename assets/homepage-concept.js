(function(){
var b=document.querySelector('.burger'),d=document.getElementById('drawer');
function set(o){d.hidden=!o;b.setAttribute('aria-expanded',o);b.setAttribute('aria-label',o?'Close menu':'Open menu');}
b.addEventListener('click',function(){set(d.hidden)});
d.addEventListener('click',function(e){if(e.target.closest('a'))set(false)});
document.addEventListener('keydown',function(e){if(e.key==='Escape')set(false)});
// Live Google reviews. If the endpoint is slow or empty the printed cards stay.
var grid=document.getElementById('review-grid');
var ctl=window.AbortController?new AbortController():null;
if(ctl)setTimeout(function(){ctl.abort()},12000);
fetch('/api/reviews',ctl?{signal:ctl.signal}:{}).then(function(r){return r.ok?r.json():null}).then(function(data){
 if(!data||data.live===false)return;
 function all(s,v){document.querySelectorAll(s).forEach(function(e){e.textContent=v})}
 if(Number(data.rating)>0)all('[data-rating]',Number(data.rating).toFixed(1));
 if(Number(data.count)>0)all('[data-count]',String(data.count));
 function el(tag,cls,text){var e=document.createElement(tag);if(cls)e.className=cls;if(text)e.textContent=text;return e}
 var cards=(data.reviews||[]).filter(function(r){return r.author&&r.text&&r.text.length>=80&&r.text.length<=520})
  .sort(function(a,z){return Date.parse(z.createTime)-Date.parse(a.createTime)}).slice(0,3).map(function(r){
   var f=el('figure','review'),s=el('div','stars','★★★★★'.slice(0,Math.round(r.rating)));s.setAttribute('aria-label',Math.round(r.rating)+' out of 5 stars');
   var q=el('blockquote');q.appendChild(el('p','',r.text));
   var c=el('figcaption'),a=el('span','ava',r.author.trim().charAt(0).toUpperCase()),w=el('span');a.setAttribute('aria-hidden','true');
   w.appendChild(el('b','',r.author));w.appendChild(el('small','','Google review'));c.appendChild(a);c.appendChild(w);
   f.appendChild(s);f.appendChild(q);f.appendChild(c);return f;});
 if(!cards.length)return;
 var keep=cards.concat([].slice.call(grid.children)).slice(0,3);
 grid.textContent='';keep.forEach(function(n){grid.appendChild(n)});
 grid.setAttribute('data-live','1');
}).catch(function(){});
})();
