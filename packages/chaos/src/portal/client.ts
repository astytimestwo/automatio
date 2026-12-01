/**
 * Script served with every portal page. It wires behaviour through inline handlers
 * and DOM relationships, never through ids or class names, so the portal keeps
 * working whatever a mutation does to its markup.
 */
export const PORTAL_JS = `
window.P = (function () {
  function post(url, data) {
    return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data || {}), credentials: 'same-origin' });
  }
  function note(name, detail) {
    try { navigator.sendBeacon('/__portal/act', new Blob([JSON.stringify({ name: name, detail: detail || null, path: location.pathname })], { type: 'application/json' })); } catch (e) {}
  }
  function byPath(path) {
    var node = document.body;
    for (var i = 0; i < path.length && node; i++) node = node.children[path[i]];
    return node || null;
  }
  function toast(text) {
    var el = document.createElement('div');
    el.setAttribute('role', 'status');
    el.style.cssText = 'position:fixed;top:64px;right:24px;background:#17693a;color:#fff;padding:10px 14px;border-radius:8px;font-weight:600;z-index:90';
    el.textContent = text;
    document.body.appendChild(el);
    setTimeout(function () { el.remove(); }, 2500);
  }
  return {
    post: post,
    note: note,
    toast: toast,
    exportInvoice: function (id) { location.href = '/invoices/' + id + '/export'; },
    exportAll: function () { location.href = '/invoices/export-all'; },
    remind: function (id) { post('/invoices/' + id + '/remind').then(function () { toast('Reminder sent'); }); },
    voidInvoice: function (id) { post('/invoices/' + id + '/void').then(function () { toast('Invoice voided'); }); },
    duplicate: function (id) { post('/invoices/' + id + '/duplicate').then(function () { toast('Invoice duplicated'); }); },
    toggleMenu: function (button) {
      var menu = button.nextElementSibling;
      if (!menu) return;
      var open = menu.hasAttribute('hidden');
      if (open) menu.removeAttribute('hidden'); else menu.setAttribute('hidden', '');
      button.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (open) note('menu-open');
    },
    closeLayer: function (button, kind, how) {
      var layer = button;
      while (layer && layer.parentElement !== document.body) layer = layer.parentElement;
      if (layer) layer.remove();
      post('/__portal/dismiss', { kind: kind, how: how });
    },
    consent: function (button, choice) {
      var layer = button;
      while (layer && layer.parentElement !== document.body) layer = layer.parentElement;
      if (layer) layer.remove();
      post('/__portal/consent', { choice: choice });
    },
    follow: function (button, kind, url) {
      post('/__portal/dismiss', { kind: kind, how: 'followed' }).then(function () { location.href = url; });
    },
    showLater: function (delay) {
      var template = document.currentScript ? document.currentScript.previousElementSibling : null;
      setTimeout(function () {
        if (template && template.content) document.body.appendChild(template.content.cloneNode(true));
      }, delay);
    },
    pinChat: function (path) {
      var widget = document.currentScript ? document.currentScript.previousElementSibling : null;
      function place() {
        var target = byPath(path);
        if (!widget || !widget.isConnected) return;
        if (!target) { widget.style.right = '20px'; widget.style.bottom = '20px'; return; }
        var rect = target.getBoundingClientRect();
        var left = Math.max(8, Math.min(window.innerWidth - 308, rect.left + rect.width / 2 - 150));
        var top = Math.max(8, Math.min(window.innerHeight - 190, rect.top + rect.height / 2 - 40));
        widget.style.left = left + 'px';
        widget.style.top = top + 'px';
      }
      place();
      window.addEventListener('scroll', place, true);
      window.addEventListener('resize', place);
      setInterval(place, 250);
    },
    minimizeChat: function (button) {
      var widget = button;
      while (widget && widget.parentElement !== document.body) widget = widget.parentElement;
      if (widget) widget.remove();
      post('/__portal/dismiss', { kind: 'chat', how: 'minimized' });
    },
    startChat: function () { note('chat-start'); toast('An agent will be with you shortly'); },
    captcha: function (box) {
      var form = box.form || box.closest('form');
      post('/__portal/captcha').then(function (response) { return response.json(); }).then(function (data) {
        var field = form ? form.querySelector('input[type=hidden]') : null;
        if (field) field.value = data.token;
        box.disabled = true;
      });
    },
    loadFragment: function (url) {
      var holder = document.currentScript ? document.currentScript.previousElementSibling : null;
      fetch(url, { credentials: 'same-origin' }).then(function (response) { return response.text(); }).then(function (html) {
        if (!holder) return;
        var box = document.createElement('div');
        box.innerHTML = html;
        holder.replaceWith.apply(holder, Array.prototype.slice.call(box.childNodes));
      });
    }
  };
})();
`;
