/* The "Copy code" buttons of the theme gallery. The code of every extra theme is already in the page (a data block that is
   never run), so pressing a button loads nothing and sends nothing. Without JavaScript the buttons stay hidden and the
   Download links still work. The words on the buttons come from data-* attributes of the section. */
(function () {
  'use strict';
  var root = document.querySelector('[data-themes]');
  if (!root) return;

  var status = root.querySelector('[data-themes-status]');
  var text = root.dataset;                 // copy, copied, failed
  var timers = [];

  function copyText(value) {
    if (navigator.clipboard && navigator.clipboard.writeText && window.isSecureContext) {
      return navigator.clipboard.writeText(value);
    }
    // older browsers, or a page that is not on https: select a hidden box and copy from it
    return new Promise(function (resolve, reject) {
      var back = document.activeElement;
      var box = document.createElement('textarea');
      var ok = false;
      box.value = value;
      box.setAttribute('readonly', '');
      box.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0';
      document.body.appendChild(box);
      box.select();
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(box);
      if (back && back.focus) back.focus();
      if (ok) resolve(); else reject(new Error('copy'));
    });
  }

  function show(button, id, message) {
    var name = button.getAttribute('data-name') || '';
    window.clearTimeout(timers[id]);
    button.textContent = message;
    // a live region says nothing when its text does not change: empty it first
    status.textContent = '';
    window.setTimeout(function () { status.textContent = name + ': ' + message; }, 60);
    timers[id] = window.setTimeout(function () { button.textContent = text.copy; }, 2200);
  }

  Array.prototype.forEach.call(root.querySelectorAll('[data-copy-theme]'), function (button, id) {
    var block = document.getElementById(button.getAttribute('data-copy-theme'));
    if (!block) return;                    // no code in the page: no button
    button.textContent = text.copy;
    button.hidden = false;
    button.addEventListener('click', function () {
      copyText(block.textContent).then(
        function () { show(button, id, text.copied); },
        function () { show(button, id, text.failed); }
      );
    });
  });
})();
