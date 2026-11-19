/* The miniature timeline of the website: three made-up posts, then the panel. The button brings the next three.
   Nothing is loaded from anywhere; the posts are already in the page. Texts for the button come from data-* attributes. */
(function () {
  'use strict';
  var root = document.querySelector('[data-demo]');
  if (!root) return;

  var scroller = root.querySelector('.scroller');
  var posts = Array.prototype.slice.call(root.querySelectorAll('.post'));
  var skeleton = root.querySelector('.skeleton');
  var gate = root.querySelector('.gate');
  var button = gate.querySelector('button');
  var status = root.querySelector('[role="status"]');
  var text = root.dataset;
  var PER = 3;
  var total = Math.ceil(posts.length / PER);
  var batch = 1;
  var busy = false;
  var calm = window.matchMedia('(prefers-reduced-motion: reduce)');

  function say(template) {
    status.textContent = template.replace('{n}', batch).replace('{total}', total);
  }
  function label() {
    button.textContent = batch >= total ? text.restart : text.load;
  }
  function scrollTo(top) {
    scroller.scrollTo({ top: top, behavior: calm.matches ? 'auto' : 'smooth' });
  }

  function loadNext() {
    var first = posts[batch * PER];
    skeleton.hidden = true;
    for (var i = batch * PER; i < Math.min(posts.length, (batch + 1) * PER); i++) {
      posts[i].hidden = false;
      posts[i].classList.add('is-new');
    }
    batch++;
    gate.classList.remove('is-loading');
    button.removeAttribute('aria-disabled');
    label();
    say(text.loaded);
    scrollTo(first.offsetTop);
    busy = false;
  }

  function reset() {
    posts.forEach(function (post, i) {
      post.classList.remove('is-new');
      post.hidden = i >= PER;
    });
    batch = 1;
    label();
    say(text.reset);
    scroller.scrollTo({ top: 0, behavior: 'auto' });
  }

  button.addEventListener('click', function () {
    if (busy) return;
    if (batch >= total) { reset(); return; }
    busy = true;
    button.setAttribute('aria-disabled', 'true');
    button.textContent = text.loading;
    gate.classList.add('is-loading');
    skeleton.hidden = false;
    scrollTo(scroller.scrollHeight);
    window.setTimeout(loadNext, calm.matches ? 150 : 900);
  });

  label();
  button.hidden = false;      // without JavaScript there is nothing to press, so the button stays hidden
})();
