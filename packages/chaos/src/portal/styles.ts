/** Stylesheet of the mock portal. Class names here are what the class-renaming mutation rewrites. */
export const PORTAL_CSS = `
*,*::before,*::after{box-sizing:border-box}
html{font-family:"Open Sans","Segoe UI",Helvetica,Arial,sans-serif;font-size:14px;color:#1c2330;background:#f4f5f8}
body{margin:0;min-height:100vh}
a{color:#2452d6;text-decoration:none}
a:hover{text-decoration:underline}
h1{font-size:22px;margin:0;font-weight:650;letter-spacing:-.01em}
h2{font-size:14px;margin:0 0 12px;font-weight:650}
p{margin:0 0 10px}
.muted{color:#6a7385}
.app-shell{display:grid;grid-template-columns:216px 1fr;min-height:100vh}
.sidebar{background:#141a26;color:#c9d0de;padding:18px 12px;display:flex;flex-direction:column;gap:2px}
.sidebar .brand{color:#fff;font-weight:700;font-size:16px;padding:4px 10px 18px;letter-spacing:.01em}
.sidebar .brand span{color:#7aa2ff}
.nav-item{display:block;color:#c9d0de;padding:8px 10px;border-radius:6px;font-weight:500}
.nav-item:hover{background:#1e2636;text-decoration:none}
.nav-item.is-active{background:#243049;color:#fff}
.sidebar-foot{margin-top:auto;font-size:12px;color:#7d879b;padding:10px}
.workspace{display:flex;flex-direction:column;min-width:0}
.topbar{height:52px;background:#fff;border-bottom:1px solid #e3e6ee;display:flex;align-items:center;gap:12px;padding:0 24px}
.topbar .search{flex:1;max-width:340px}
.topbar .spacer{flex:1}
.user-chip{display:flex;align-items:center;gap:8px;font-weight:600}
.avatar{width:28px;height:28px;border-radius:50%;background:#dfe6fb;color:#2452d6;display:grid;place-items:center;font-size:12px;font-weight:700}
.content{padding:24px;max-width:1120px;width:100%}
.page-head{display:flex;flex-wrap:wrap;align-items:center;gap:12px;margin-bottom:18px}
.page-head .crumbs{flex-basis:100%;font-size:12px;color:#6a7385}
.page-title-row{display:flex;align-items:center;gap:10px;flex:1}
.head-actions,.invoice-toolbar{display:flex;gap:8px;align-items:center}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:34px;padding:0 14px;border-radius:6px;border:1px solid transparent;font:inherit;font-weight:600;cursor:pointer;white-space:nowrap;user-select:none}
.btn:hover{text-decoration:none;filter:brightness(.97)}
.btn-primary{background:#2452d6;color:#fff}
.btn-secondary{background:#fff;color:#1c2330;border-color:#cfd5e2}
.btn-ghost{background:transparent;color:#3a4459;border-color:transparent}
.btn-ghost:hover{background:#eceff5}
.btn-danger-ghost{background:transparent;color:#b3261e}
.btn[disabled],.btn.is-disabled{opacity:.5;cursor:not-allowed}
.card{background:#fff;border:1px solid #e3e6ee;border-radius:10px;padding:18px}
.card-foot{display:flex;justify-content:flex-end;gap:8px;margin-top:14px;padding-top:14px;border-top:1px solid #eef0f5;min-height:8px}
.card-foot:empty{display:none}
.grid-2{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1fr);gap:16px;align-items:start}
.kpis{display:grid;grid-template-columns:repeat(3,1fr);gap:16px;margin-bottom:16px}
.kpi .label{font-size:12px;color:#6a7385;font-weight:600;text-transform:uppercase;letter-spacing:.04em}
.kpi .value{font-size:24px;font-weight:700;margin-top:6px;font-variant-numeric:tabular-nums}
.data-table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #e3e6ee;border-radius:10px;overflow:hidden}
.data-table th{font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:#6a7385;text-align:left;padding:10px 14px;background:#fafbfd;border-bottom:1px solid #e3e6ee;font-weight:650}
.data-table td{padding:11px 14px;border-bottom:1px solid #eef0f5}
.data-table tr:last-child td{border-bottom:0}
.data-table .num{text-align:right;font-variant-numeric:tabular-nums}
.line-items{width:100%;border-collapse:collapse}
.line-items th{font-size:12px;color:#6a7385;text-align:left;padding:6px 0;border-bottom:1px solid #e3e6ee}
.line-items td{padding:9px 0;border-bottom:1px solid #eef0f5}
.line-items .num{text-align:right;font-variant-numeric:tabular-nums;padding-left:18px;white-space:nowrap}
.totals{display:flex;justify-content:flex-end;gap:28px;padding-top:12px;font-weight:700;font-size:15px}
.badge{display:inline-block;font-size:12px;font-weight:650;padding:2px 9px;border-radius:999px;background:#eceff5;color:#3a4459}
.badge-open{background:#e3ebff;color:#2046b8}
.badge-paid{background:#dff5e6;color:#17693a}
.badge-overdue{background:#fde4e1;color:#a3261c}
.badge-draft{background:#eceff5;color:#566076}
.filters{display:flex;gap:10px;margin-bottom:12px}
input[type=text],input[type=email],input[type=password],input[type=search],input:not([type]),select,textarea{height:34px;border:1px solid #cfd5e2;border-radius:6px;padding:0 10px;font:inherit;background:#fff;color:#1c2330;width:100%}
input:focus,select:focus{outline:2px solid #9db6ff;outline-offset:0;border-color:#2452d6}
.field{display:flex;flex-direction:column;gap:5px;margin-bottom:14px}
.field label{font-weight:600;font-size:13px}
.field .hint{font-size:12px;color:#6a7385}
.form-grid{display:grid;grid-template-columns:1fr 1fr;gap:0 16px}
.form-actions{display:flex;gap:8px;margin-top:6px}
.settings-form{max-width:640px}
.auth{min-height:100vh;display:grid;place-items:center;background:#eef1f7;padding:24px}
.auth-card{width:380px;background:#fff;border:1px solid #e3e6ee;border-radius:12px;padding:28px}
.auth-card .brand{font-weight:700;font-size:18px;margin-bottom:14px}
.auth-card .brand span{color:#2452d6}
.auth-card h1{font-size:18px;margin-bottom:18px}
.auth-card .row{display:flex;justify-content:space-between;align-items:center;margin:2px 0 16px;font-size:13px}
.auth-card .login-submit{width:100%}
.check{display:flex;align-items:center;gap:6px;font-weight:500}
.alert{padding:10px 12px;border-radius:6px;margin-bottom:14px;font-weight:500}
.alert-error{background:#fde4e1;color:#8a1f17}
.toast{position:fixed;top:64px;right:24px;background:#17693a;color:#fff;padding:10px 14px;border-radius:8px;font-weight:600;box-shadow:0 6px 20px rgba(20,26,38,.18)}
.dl{display:grid;grid-template-columns:110px 1fr;gap:6px 10px;margin:0}
.dl dt{color:#6a7385}
.dl dd{margin:0}
.activity{list-style:none;margin:0;padding:0}
.activity li{padding:7px 0;border-bottom:1px solid #eef0f5;font-size:13px}
.action-bar{position:sticky;bottom:0;display:flex;justify-content:flex-end;gap:8px;padding:10px 0;margin-top:16px;background:linear-gradient(#f4f5f800,#f4f5f8 40%)}
.action-bar:empty{display:none}
.menu-wrap{position:relative}
.menu{position:absolute;right:0;top:38px;min-width:190px;background:#fff;border:1px solid #dfe3ec;border-radius:8px;box-shadow:0 10px 30px rgba(20,26,38,.16);padding:4px;z-index:20;display:flex;flex-direction:column}
.menu[hidden]{display:none}
.menu button,.menu a{all:unset;display:block;padding:8px 10px;border-radius:5px;cursor:pointer;font-weight:500}
.menu button:hover,.menu a:hover{background:#eef1f7}
.invoice-cards{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
.invoice-card{background:#fff;border:1px solid #e3e6ee;border-radius:10px;padding:14px}
.invoice-card header{display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;font-weight:650}
.skeleton{display:grid;gap:10px}
.skeleton .bar{height:16px;border-radius:5px;background:linear-gradient(90deg,#e6e9f0,#f1f3f8,#e6e9f0);background-size:200% 100%;animation:shimmer 1.2s linear infinite}
.skeleton .bar.wide{height:38px}
@keyframes shimmer{to{background-position:-200% 0}}
.cookie-banner{position:fixed;left:0;right:0;bottom:0;background:#141a26;color:#e8ecf5;padding:22px 28px;display:flex;flex-direction:column;gap:14px;z-index:60;box-shadow:0 -8px 30px rgba(20,26,38,.28)}
.cookie-banner h2{color:#fff;font-size:16px;margin:0}
.cookie-banner .cookie-actions{display:flex;gap:10px;flex-wrap:wrap}
.cookie-banner .btn-secondary{background:transparent;color:#e8ecf5;border-color:#56617a}
.modal-backdrop{position:fixed;inset:0;background:rgba(15,20,32,.55);display:grid;place-items:center;z-index:80}
.modal{width:440px;max-width:calc(100vw - 40px);background:#fff;border-radius:12px;padding:24px;position:relative;box-shadow:0 24px 70px rgba(15,20,32,.4)}
.modal h2{font-size:18px;margin-bottom:8px}
.modal .modal-close{position:absolute;top:12px;right:12px;width:30px;height:30px;border:0;background:transparent;font-size:20px;line-height:1;border-radius:6px;cursor:pointer;color:#566076}
.modal .modal-close:hover{background:#eceff5}
.modal .modal-actions{display:flex;gap:8px;justify-content:flex-end;margin-top:18px}
.chat-widget{position:fixed;z-index:70;width:300px;background:#fff;border:1px solid #dfe3ec;border-radius:12px;box-shadow:0 14px 40px rgba(20,26,38,.24);overflow:hidden}
.chat-widget .chat-head{display:flex;align-items:center;justify-content:space-between;background:#2452d6;color:#fff;padding:10px 12px;font-weight:650}
.chat-widget .chat-head button{all:unset;cursor:pointer;width:24px;height:24px;display:grid;place-items:center;border-radius:5px;font-size:16px}
.chat-widget .chat-head button:hover{background:rgba(255,255,255,.18)}
.chat-widget .chat-body{padding:12px;display:grid;gap:10px}
.chat-bubble{position:fixed;right:20px;bottom:20px;width:52px;height:52px;border-radius:50%;background:#2452d6;color:#fff;border:0;font-size:22px;cursor:pointer;z-index:70;box-shadow:0 8px 24px rgba(20,26,38,.3)}
.captcha-box{display:flex;align-items:center;gap:12px;border:1px solid #cfd5e2;border-radius:8px;padding:14px;background:#fafbfd;margin:6px 0 16px;max-width:320px}
.captcha-box input{width:22px;height:22px}
.captcha-box .captcha-brand{margin-left:auto;font-size:11px;color:#6a7385;text-align:right}
.pay-form{max-width:460px}
.locked-note{font-size:12px;color:#6a7385;margin-top:8px}
`;
