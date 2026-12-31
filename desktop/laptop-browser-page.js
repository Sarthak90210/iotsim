'use strict';
const $ = id => document.getElementById(id);
$('go').onsubmit = e => { e.preventDefault(); bar.go($('address').value); };
for (const id of ['back', 'forward', 'again']) $(id).onclick = () => bar[id]();
bar.show(s => {
  if (document.activeElement !== $('address') || s.moved) $('address').value = s.address;
  $('back').disabled = !s.back; $('forward').disabled = !s.forward; $('note').textContent = s.note; $('note').title = s.note;
});
