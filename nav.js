/**
 * Shared slide-out side menu for the scanner UI pages.
 *
 * Plain HTML/CSS/JS - a side drawer does not need a framework. This file is
 * the single place the page list lives; add a link here once and every page
 * that loads this script gets it, rather than editing a nav bar in each file.
 *
 * Usage: <script src="nav.js" data-active="scan"></script>
 * data-active marks which link is "you are here" (matches a data-page value
 * below).
 */
(function () {
  'use strict';

  var PAGES = [
    { id: 'scan', label: 'Scan', href: 'mini.html' },
    { id: 'files', label: 'Files', href: 'files.html' },
    { id: 'settings', label: 'Settings', href: 'settings.html' },
    { id: 'health', label: 'Health', href: 'health.html' }
  ];

  // Not one of ours - the original scanservjs Vue app, kept around for
  // preview/crop-region selection this suite doesn't have. Opens in a new
  // tab and gets a visual break so it doesn't read as another page in this
  // set.
  var EXTERNAL = { label: 'Full scanservjs UI', href: 'index.html' };

  var script = document.currentScript;
  var active = script ? script.dataset.active : '';

  var style = document.createElement('style');
  style.textContent = [
    '#nav-toggle {',
    '  position: fixed; top: 10px; left: 10px; z-index: 40;',
    '  width: 40px; height: 40px; border-radius: 8px;',
    '  border: 1px solid var(--line, #d9dce1); background: var(--panel, #fff);',
    '  color: var(--ink, #16191d); font: inherit; cursor: pointer;',
    '  display: flex; align-items: center; justify-content: center;',
    '}',
    '#nav-toggle span, #nav-toggle span::before, #nav-toggle span::after {',
    '  content: ""; display: block; width: 18px; height: 2px;',
    '  background: currentColor; position: relative;',
    '}',
    '#nav-toggle span::before { position: absolute; top: -6px; }',
    '#nav-toggle span::after { position: absolute; top: 6px; }',
    '#nav-scrim {',
    '  position: fixed; inset: 0; background: rgba(0,0,0,.4);',
    '  z-index: 41; display: none;',
    '}',
    '#nav-scrim.open { display: block; }',
    '#nav-drawer {',
    '  position: fixed; top: 0; left: 0; bottom: 0; width: 240px;',
    '  background: var(--panel, #fff); border-right: 1px solid var(--line, #d9dce1);',
    '  z-index: 42; transform: translateX(-100%); transition: transform .18s ease;',
    '  padding: 60px 0 16px; overflow-y: auto;',
    '}',
    '#nav-drawer.open { transform: translateX(0); }',
    '#nav-drawer a {',
    '  display: block; padding: 12px 20px; color: var(--ink, #16191d);',
    '  text-decoration: none; font-size: 15px; font-weight: 500;',
    '}',
    '#nav-drawer a.active { color: var(--accent, #b4272b); font-weight: 700; }',
    '#nav-drawer a:hover { background: var(--bg, #f4f5f7); }',
    '#nav-drawer .nav-divider { margin: 8px 20px; border-top: 1px solid var(--line, #d9dce1); }',
    '#nav-drawer .nav-external { color: var(--muted, #61676f); font-size: 13px; }',
    '/* Body content starts clear of the fixed toggle button */',
    'body { padding-top: 52px; }'
  ].join('\n');
  document.head.appendChild(style);

  var toggle = document.createElement('button');
  toggle.id = 'nav-toggle';
  toggle.setAttribute('aria-label', 'Menu');
  toggle.innerHTML = '<span></span>';

  var scrim = document.createElement('div');
  scrim.id = 'nav-scrim';

  var drawer = document.createElement('nav');
  drawer.id = 'nav-drawer';
  drawer.innerHTML = PAGES.map(function (p) {
    return '<a href="' + p.href + '"' +
           (p.id === active ? ' class="active"' : '') + '>' + p.label + '</a>';
  }).join('') +
    '<div class="nav-divider"></div>' +
    '<a class="nav-external" href="' + EXTERNAL.href + '" target="_blank" rel="noopener">' +
      EXTERNAL.label + ' ↗</a>';

  function open() { scrim.classList.add('open'); drawer.classList.add('open'); }
  function close() { scrim.classList.remove('open'); drawer.classList.remove('open'); }

  toggle.addEventListener('click', function () {
    drawer.classList.contains('open') ? close() : open();
  });
  scrim.addEventListener('click', close);
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { close(); }
  });

  document.body.appendChild(toggle);
  document.body.appendChild(scrim);
  document.body.appendChild(drawer);
})();
