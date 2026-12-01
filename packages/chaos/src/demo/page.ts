import { BRAND_NAME } from '../portal/data.ts';
import { EXPORT_TARGET } from '../workflows/billing.ts';

/**
 * The demo page: the mock portal's invoice page as editable HTML and CSS beside a
 * live preview, with one-click presets that apply the demo scenario's mutations.
 * It talks to the portal's control endpoints only; nothing here is part of the product.
 */
export function demoPage(options: { debuggerUrl: string | null; email: string; password: string }): string {
  const path = `/invoices/${EXPORT_TARGET}`;
  const config = JSON.stringify({ path, debuggerUrl: options.debuggerUrl, email: options.email, password: options.password });
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Break the portal · demo</title>
<style>
  :root { color-scheme: dark; --bg:#0a0b0d; --surface:#0f1013; --raised:#15171b; --border:#212429; --strong:#2f333b; --text:#e3e5e9; --muted:#8b919c; --accent:#7f88f7; --ok:#3fb96a; --heal:#e2a214; --bad:#ef5148; }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; }
  body { background: var(--bg); color: var(--text); font: 12.5px/1.45 Inter, "Adwaita Sans", "Open Sans", system-ui, sans-serif; display: grid; grid-template-rows: 44px minmax(0, 1fr); }
  header { display: flex; align-items: center; gap: 12px; padding: 0 12px; background: var(--surface); border-bottom: 1px solid var(--border); }
  h1 { font-size: 13px; margin: 0; font-weight: 600; }
  .sub { color: var(--muted); }
  .spacer { flex: 1; }
  button, a.btn { height: 26px; padding: 0 10px; border: 1px solid var(--strong); border-radius: 5px; background: var(--raised); color: var(--text); font: inherit; cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; white-space: nowrap; transition: background 140ms, border-color 140ms; }
  button:hover, a.btn:hover { background: #1b1d22; border-color: #3a3f48; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #0b0c10; font-weight: 600; }
  button.on { border-color: var(--heal); color: var(--heal); }
  label.seed { color: var(--muted); display: inline-flex; align-items: center; gap: 6px; }
  input[type=number] { width: 70px; height: 26px; background: var(--raised); border: 1px solid var(--strong); border-radius: 5px; color: var(--text); font: 12px ui-monospace, "Adwaita Mono", monospace; padding: 0 6px; }
  main { display: grid; grid-template-columns: minmax(340px, 42%) minmax(0, 1fr); min-height: 0; }
  .editor { display: flex; flex-direction: column; min-height: 0; border-right: 1px solid var(--border); background: var(--surface); }
  .tabs { display: flex; align-items: center; height: 32px; padding: 0 6px; border-bottom: 1px solid var(--border); }
  .tab { background: none; border: 0; border-bottom: 1.5px solid transparent; border-radius: 0; height: 32px; color: var(--muted); }
  .tab:hover { background: none; color: var(--text); }
  .tab.active { color: var(--text); border-bottom-color: var(--accent); }
  .state { margin-left: auto; color: var(--muted); font-size: 11px; padding-right: 8px; }
  .state.edited { color: var(--heal); }
  textarea { flex: 1; min-height: 0; resize: none; border: 0; outline: 0; background: var(--bg); color: #cfd3da; font: 12px/1.55 "JetBrains Mono", "Adwaita Mono", ui-monospace, Menlo, Consolas, monospace; padding: 12px; tab-size: 2; white-space: pre; overflow: auto; }
  textarea[hidden] { display: none; }
  .preview { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
  .bar { display: flex; align-items: center; gap: 8px; height: 32px; padding: 0 12px; border-bottom: 1px solid var(--border); color: var(--muted); font: 11.5px ui-monospace, "Adwaita Mono", monospace; }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--ok); }
  iframe { flex: 1; border: 0; background: #fff; width: 100%; min-height: 0; }
</style>
</head>
<body>
<header>
  <h1>Break the portal</h1>
  <span class="sub">${BRAND_NAME} · invoice ${EXPORT_TARGET}</span>
  <span class="spacer"></span>
  <label class="seed">seed <input id="seed" type="number" value="1" min="1"></label>
  <button id="preset" class="primary" title="Apply the demo scenario: classes renamed, export button moved, promo modal">Break it</button>
  <button data-mutation="rename-classes">Rename classes</button>
  <button data-mutation="move-export">Move button</button>
  <button data-mutation="promo-modal">Promo modal</button>
  <button id="reset" title="Restore the portal and clear the selector cache">Reset</button>
  <a class="btn" id="debugger" target="_blank" rel="noopener" hidden>Open debugger</a>
</header>
<main>
  <section class="editor">
    <div class="tabs">
      <button class="tab active" data-tab="html">HTML</button>
      <button class="tab" data-tab="css">CSS</button>
      <span class="state" id="state">loading…</span>
    </div>
    <textarea id="html" spellcheck="false" aria-label="HTML of the invoice page"></textarea>
    <textarea id="css" spellcheck="false" aria-label="CSS of the portal" hidden></textarea>
  </section>
  <section class="preview">
    <div class="bar"><span class="dot"></span><span id="address"></span></div>
    <iframe id="frame" title="Live preview of the portal"></iframe>
  </section>
</main>
<script>
(function () {
  var config = ${config};
  var html = document.getElementById('html');
  var css = document.getElementById('css');
  var frame = document.getElementById('frame');
  var state = document.getElementById('state');
  var seed = document.getElementById('seed');
  var active = {};
  var timer = null;
  document.getElementById('address').textContent = location.origin + config.path;
  if (config.debuggerUrl) { var link = document.getElementById('debugger'); link.href = config.debuggerUrl; link.hidden = false; }

  function post(url, data) {
    return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data || {}) });
  }
  function signIn() {
    return fetch('/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'email=' + encodeURIComponent(config.email) + '&password=' + encodeURIComponent(config.password), redirect: 'manual' });
  }
  function reload() { frame.src = config.path + '?t=' + Date.now(); }
  function load() {
    return fetch('/__portal/source?path=' + encodeURIComponent(config.path)).then(function (r) { return r.json(); }).then(function (source) {
      html.value = source.html;
      css.value = source.css;
      state.textContent = 'as served';
      state.className = 'state';
    });
  }
  function mutationList() {
    var scope = ['invoice'];
    return Object.keys(active).filter(function (id) { return active[id]; }).map(function (id) { return { id: id, pages: scope }; });
  }
  function apply() {
    Array.prototype.forEach.call(document.querySelectorAll('[data-mutation]'), function (button) { button.classList.toggle('on', !!active[button.dataset.mutation]); });
    return post('/__portal/mutations', { mutations: JSON.stringify(mutationList()), seed: String(seed.value || '1') }).then(signIn).then(load).then(reload);
  }
  function edited() {
    state.textContent = 'edited by hand';
    state.className = 'state edited';
    clearTimeout(timer);
    timer = setTimeout(function () {
      post('/__portal/source?path=' + encodeURIComponent(config.path), { html: html.value, css: css.value }).then(reload);
    }, 350);
  }
  html.addEventListener('input', edited);
  css.addEventListener('input', edited);
  Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (tab) {
    tab.addEventListener('click', function () {
      Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (other) { other.classList.toggle('active', other === tab); });
      html.hidden = tab.dataset.tab !== 'html';
      css.hidden = tab.dataset.tab !== 'css';
    });
  });
  Array.prototype.forEach.call(document.querySelectorAll('[data-mutation]'), function (button) {
    button.addEventListener('click', function () { active[button.dataset.mutation] = !active[button.dataset.mutation]; apply(); });
  });
  document.getElementById('preset').addEventListener('click', function () {
    active = { 'rename-classes': true, 'move-export': true, 'promo-modal': true };
    apply();
  });
  document.getElementById('reset').addEventListener('click', function () {
    active = {};
    post('/__portal/reset?demo=1').then(apply);
  });
  seed.addEventListener('change', apply);
  signIn().then(function () {
    return fetch('/__portal/mutations').then(function (r) { return r.json(); });
  }).then(function (current) {
    (current.mutations || []).forEach(function (mutation) { active[mutation.id] = true; });
    seed.value = current.seed || 1;
    Array.prototype.forEach.call(document.querySelectorAll('[data-mutation]'), function (button) { button.classList.toggle('on', !!active[button.dataset.mutation]); });
    return load();
  }).then(reload);
})();
</script>
</body>
</html>`;
}
