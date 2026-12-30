// The configuration page. The extension owns all state; this only shows it.
(() => {
  const vscode = acquireVsCodeApi();
  const $ = id => document.getElementById(id);
  const MAX_RESULTS = 300;
  let nodes = [], states = [], children = [], byName = new Map();
  const saved = vscode.getState() ?? {};
  let menu = saved.menu ?? 0, selected = -1, open = new Set(saved.open ?? [0]);
  $('all').checked = saved.all ?? false;
  /** What is known about the selected option. `files` arrives later than `info`. */
  let info, files;
  let review, reviewSaved = false, reviewShown = false;

  const el = (tag, props = {}, ...kids) => {
    const e = Object.assign(document.createElement(tag), props);
    e.append(...kids);
    return e;
  };
  const value = id => states[id][1], visible = id => !!states[id][2], allowed = id => states[id][3];
  const remember = () => vscode.setState({ menu, open: [...open], all: $('all').checked });
  const isMenu = id => nodes[id].kind === 'menu' || nodes[id].submenu;
  const shown = id => nodes[id].prompt && (visible(id) || $('all').checked);
  const label = id => nodes[id].prompt || nodes[id].name || '';

  /** Entries that appear under `id`, looking through nodes that have no prompt. */
  function* entries(id) {
    for (const c of children[id]) {
      if (nodes[c].prompt) yield c;
      else yield* entries(c);
    }
  }
  /** Menus directly below `id`, including those nested inside plain options. */
  function* submenus(id) {
    for (const c of entries(id)) {
      if (isMenu(c)) { if (shown(c)) yield c; }
      else yield* submenus(c);
    }
  }
  const parentMenu = id => {
    do id = nodes[id].parent; while (id > 0 && !isMenu(id));
    return Math.max(id, 0);
  };

  function drawMenus() {
    const rows = [];
    const walk = (id, depth) => {
      const subs = [...submenus(id)];
      const expanded = open.has(id);
      const row = el('div', { className: 'menu' + (id === menu ? ' selected' : ''), tabIndex: 0, title: label(id) },
        el('span', { className: 'twisty', textContent: subs.length ? (expanded ? '⌄' : '›') : '' }), label(id));
      row.setAttribute('role', 'treeitem');
      if (subs.length) row.setAttribute('aria-expanded', expanded);
      row.style.paddingLeft = `${depth * 12}px`;
      row.dataset.menu = id;
      rows.push(row);
      if (expanded) subs.forEach(s => walk(s, depth + 1));
    };
    walk(0, 0);
    const focus = document.activeElement?.dataset?.menu;
    $('menus').replaceChildren(...rows);
    if (focus) $('menus').querySelector(`[data-menu="${focus}"]`)?.focus();
  }

  function control(id) {
    const n = nodes[id], box = el('div', { className: 'control' });
    if (n.kind !== 'config') return box;
    if (n.type === 'bool' || n.type === 'tristate') {
      const choices = n.radio ? [['y', 'Select', 4]]
        : [['n', 'Off', 1], ...(n.type === 'tristate' ? [['m', 'Module', 2]] : []), ['y', n.type === 'tristate' ? 'Built-in' : 'On', 4]];
      for (const [v, text, bit] of choices) {
        const on = value(id) === v;
        const b = el('button', { textContent: n.radio && on ? 'Selected' : text, disabled: !visible(id) || (!n.radio && !(allowed(id) & bit)) });
        b.setAttribute('aria-pressed', on);
        b.dataset.key = `${id}:${v}`;
        b.onclick = () => { select(id); if (!on) set(id, v); };
        box.append(b);
      }
    } else {
      const input = el('input', { type: 'text', value: value(id), disabled: !visible(id) || !allowed(id) });
      input.setAttribute('aria-label', label(id));
      input.dataset.key = `${id}:text`;
      input.oninput = () => vscode.postMessage({ type: 'draft', id, value: input.value });
      input.onchange = () => set(id, input.value);
      box.append(input);
    }
    return box;
  }

  function optionRow(id, depth, showPath) {
    const n = nodes[id];
    const text = el('span', { className: 'text' });
    if (isMenu(id)) text.append(el('button', { className: 'link', textContent: `${label(id)} ›`, onclick: () => go(id) }));
    else text.append(label(id));
    if (n.name) text.append(el('span', { className: 'name', textContent: n.name }));
    if (showPath) text.append(el('div', { className: 'dim', textContent: pathOf(id) }));
    const row = el('div', { className: `option ${n.kind}${visible(id) ? '' : ' unavailable'}${id === selected ? ' selected' : ''}`, tabIndex: 0 },
      control(id), text);
    row.setAttribute('role', 'listitem');
    row.style.paddingLeft = `${12 + depth * 18}px`;
    row.dataset.id = id;
    return row;
  }

  const pathOf = id => {
    const parts = [];
    for (let p = parentMenu(id); p > 0; p = parentMenu(p)) parts.unshift(label(p));
    return parts.join(' › ') || 'Top level';
  };

  function search(text) {
    const words = text.toLowerCase().replace(/\bconfig_/g, '').split(/\s+/).filter(Boolean);
    const hits = [];
    nodes.forEach((n, id) => {
      if (n.kind !== 'config' && n.kind !== 'menu') return;
      if (!n.prompt || id === 0) return;
      const name = (n.name ?? '').toLowerCase(), prompt = n.prompt.toLowerCase();
      if (!words.every(w => name.includes(w) || prompt.includes(w))) return;
      hits.push([name === words.join('_') ? 0 : name.startsWith(words[0]) ? 1 : 2, visible(id) ? 0 : 1, id]);
    });
    return hits.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]).map(h => h[2]);
  }

  function drawOptions() {
    const rows = [], text = $('search').value.trim();
    if (text) {
      // Results always include unavailable options, so that a search explains why.
      const hits = search(text);
      $('crumbs').textContent = hits.length > MAX_RESULTS ? `First ${MAX_RESULTS} of ${hits.length} matches` : `${hits.length} ${hits.length === 1 ? 'match' : 'matches'}`;
      hits.slice(0, MAX_RESULTS).forEach(id => rows.push(optionRow(id, 0, true)));
    } else {
      const walk = (id, depth) => {
        for (const c of entries(id)) {
          if (shown(c)) rows.push(optionRow(c, depth));
          if (!isMenu(c)) walk(c, shown(c) ? depth + 1 : depth);
        }
      };
      $('crumbs').textContent = menu ? [pathOf(menu) === 'Top level' ? '' : pathOf(menu), label(menu)].filter(Boolean).join(' › ') : label(0);
      if (nodes[menu].kind === 'config') rows.push(optionRow(menu, 0));
      walk(menu, 0);
      if (!rows.length) rows.push(el('p', { className: 'option dim', textContent: 'Nothing here is available. Tick "Show unavailable" to see everything.' }));
    }
    const key = document.activeElement?.dataset?.key, row = document.activeElement?.dataset?.id, top = $('options').scrollTop;
    $('options').replaceChildren(...rows);
    $('options').scrollTop = top;
    const again = key ? `[data-key="${key}"]` : row ? `[data-id="${row}"]` : '';
    if (again) $('options').querySelector(again)?.focus();
  }

  const draw = () => { drawMenus(); drawOptions(); };

  function go(id) {
    menu = id;
    $('error').textContent = '';
    $('search').value = '';
    for (let p = id; p > 0; p = parentMenu(p)) open.add(p);
    open.add(0);
    remember();
    draw();
    $('options').scrollTop = 0;
  }

  function reveal(name) {
    const id = byName.get(name);
    if (id === undefined) { $('error').textContent = `${name} has no setting of its own in this kernel.`; return; }
    if (!shown(id)) $('all').checked = true;
    go(isMenu(id) ? id : parentMenu(id));
    select(id);
    $('options').querySelector(`[data-id="${id}"]`)?.scrollIntoView({ block: 'center' });
  }

  function select(id) {
    if (id !== selected) {
      info = files = undefined;
      if (nodes[id].kind === 'config' && nodes[id].name) vscode.postMessage({ type: 'files', id });
    }
    selected = id;
    reviewShown = false;
    drawSummary();
    $('error').textContent = '';
    $('options').querySelectorAll('.option').forEach(r => r.classList.toggle('selected', +r.dataset.id === id));
    vscode.postMessage({ type: 'info', id });
  }

  function set(id, v) {
    $('error').textContent = '';
    vscode.postMessage({ type: 'set', id, value: v });
  }

  /** Text with option names turned into links, such as "NET [=y] && !USB [=n]". */
  function linked(text) {
    return text.split(/([A-Z0-9_]*[A-Z][A-Z0-9_]*)/).map(part => byName.has(part)
      ? el('button', { className: 'link', textContent: part, onclick: () => reveal(part) }) : part);
  }

  const sourceLink = (file, line) => el('button', { className: 'link', textContent: line > 1 ? `${file}:${line}` : file,
    onclick: () => vscode.postMessage({ type: 'source', file, line }) });

  /** A list that starts short. */
  function longList(items) {
    const FIRST = 15, ul = el('ul', {}, ...items.slice(0, FIRST));
    if (items.length > FIRST) {
      const more = el('button', { className: 'link', textContent: `Show all ${items.length}` });
      more.onclick = () => ul.replaceChildren(...items);
      ul.append(el('li', {}, more));
    }
    return ul;
  }

  /** The files that depend on the selected option. */
  function drawFiles() {
    if (!files) return [el('h3', { textContent: 'Files' }), el('p', { className: 'dim', textContent: 'Finding files…' })];
    if (files.error) return [el('h3', { textContent: 'Files' }), el('p', { className: 'missing', textContent: files.error })];
    const { files: added, folders, partial, uses } = files.found, out = [];
    if (added.length || folders.length) {
      out.push(el('h3', { textContent: `Adds ${added.length ? count(added.length, 'file') : 'files'}` }),
        longList([...added.map(f => el('li', {}, sourceLink(f, 1))),
          ...folders.map(f => el('li', {}, sourceLink(f, 1), el('span', { className: 'dim', textContent: ' has further options' })))]),
        el('p', { className: 'dim', textContent: `Some may also need other options.${partial ? ' More files may be missing from this list, because these Makefiles are too complex to read in full.' : ''}` }));
    }
    if (uses.length) {
      out.push(el('h3', { textContent: `Changes code in ${count(uses.length, 'file')}` }), longList(uses.map(u => el('li', {}, sourceLink(u.file, u.line),
        u.count > 1 ? el('span', { className: 'dim', textContent: ` and ${count(u.count - 1, 'more place')}` }) : ''))));
    }
    return out.length ? out : [el('h3', { textContent: 'Files' }), el('p', { className: 'dim', textContent: 'No files depend directly on this option.' })];
  }

  function drawDetails(id, info) {
    const n = nodes[id], out = [el('h2', { textContent: label(id) })];
    const list = (title, items) => items.length && out.push(el('h3', { textContent: title }), el('ul', {}, ...items));
    const about = [n.name && `CONFIG_${n.name}`, n.type !== 'unknown' && n.kind === 'config' && n.type, info.range && `range ${info.range.join(' to ')}`].filter(Boolean);
    out.push(el('div', { className: 'dim' }, about.join(' · '), about.length ? ' · ' : '',
      el('button', { className: 'link', textContent: `${info.file}:${info.line}`, onclick: () => vscode.postMessage({ type: 'source', file: info.file, line: info.line }) }),
      ...(n.kind === 'config' && n.name ? [' · ', el('button', { className: 'link', textContent: 'Files', onclick: () => $('details').querySelector('.files').scrollIntoView() })] : [])));
    const missing = info.depends.filter(d => d[1] === 'n');
    if (!visible(id) && missing.length) list('Unavailable because these are not met', missing.map(d => el('li', { className: 'missing' }, ...linked(d[0]))));
    if (info.selectedBy.length && n.type !== 'string') list('Turned on by', info.selectedBy.map(d => el('li', {}, ...linked(d[0]))));
    out.push(el('p', { className: 'help', textContent: info.help || 'No help text.' }));
    if (n.kind === 'config' && n.name) out.push(el('div', { className: 'files' }, ...drawFiles()));
    list('Depends on', info.depends.map(d => el('li', {}, ...linked(d[0]))));
    list('Also turns on', info.selects.map(s => el('li', {}, ...linked(s))));
    list('Suggests', info.implies.map(s => el('li', {}, ...linked(s))));
    $('details').replaceChildren(...out);
    $('details').scrollTop = 0;
  }

  const count = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;
  const fileGroups = files => [
    ['added', files.filter(f => !f.from)],
    ['removed', files.filter(f => !f.to)],
    ['changed from built-in to module', files.filter(f => f.from === 'y' && f.to === 'm')],
    ['changed from module to built-in', files.filter(f => f.from === 'm' && f.to === 'y')],
  ].filter(g => g[1].length);

  function drawSummary() {
    $('review').hidden = !review;
    if (!review) return;
    const { options, files, error } = review;
    const effect = error ? 'Could not work out which files that affects.'
      : !files ? 'Finding the files that affects…'
      : !files.length ? 'No files added or removed.'
      : `${fileGroups(files).map(([what, g], i) => `${i ? g.length : count(g.length, 'file')} ${what}`).join(', ')}.`;
    $('summary').textContent = options.length
      ? `${reviewSaved ? 'Saved' : 'Not saved yet'}: ${count(options.length, 'option')} changed. ${effect}`
      : 'Everything is set as it was last saved.';
    $('show').hidden = !options.length;
    $('show').textContent = reviewShown ? 'Hide' : 'Show Changes';
  }

  /** The value of an option in words, as on its buttons. */
  function inWords(name, v) {
    const type = nodes[byName.get(name)]?.type;
    if (v === undefined) return type === 'bool' || type === 'tristate' || type === undefined ? 'Off' : 'unset';
    return v === 'm' ? 'Module' : v === 'y' ? (type === 'tristate' ? 'Built-in' : 'On') : v;
  }

  function drawReview() {
    const MAX_FILES = 1000, out = [];
    const list = (title, items) => out.push(el('h3', { textContent: title }), el('ul', {}, ...items.slice(0, MAX_FILES),
      ...(items.length > MAX_FILES ? [el('li', { className: 'dim', textContent: `and ${items.length - MAX_FILES} more` })] : [])));
    if (review.error) out.push(el('p', { className: 'missing', textContent: review.error }));
    for (const [what, group] of fileGroups(review.files ?? [])) {
      list(`${count(group.length, 'file')} ${what}`, group.map(f => el('li', {},
        el('button', { className: 'link', textContent: f.name, onclick: () => vscode.postMessage({ type: 'source', file: f.name, line: 1 }) }),
        what === 'added' ? el('span', { className: 'dim', textContent: f.to === 'm' ? ' module' : ' built-in' }) : '')));
    }
    if (review.files) out.push(el('p', { className: 'dim', textContent: 'Options can also change code inside files that are compiled either way. Those files are not listed.' }));
    list(`${count(review.options.length, 'option')} changed`, review.options.map(o => el('li', {}, ...linked(o.name), `: ${inWords(o.name, o.from)} → ${inWords(o.name, o.to)}`)));
    const top = $('details').scrollTop;
    $('details').replaceChildren(...out);
    $('details').scrollTop = top;
  }

  $('show').onclick = () => {
    reviewShown = !reviewShown;
    drawSummary();
    if (reviewShown) { drawReview(); $('details').scrollTop = 0; }
    else if (selected >= 0) vscode.postMessage({ type: 'info', id: selected });
    else $('details').replaceChildren();
  };
  $('menus').onclick = e => {
    const row = e.target.closest('.menu');
    if (!row) return;
    const id = +row.dataset.menu;
    if (e.target.className === 'twisty' || id === menu) {
      if (open.has(id)) open.delete(id); else open.add(id);
      remember();
      drawMenus();
      if (id === menu) return;
    }
    if (e.target.className !== 'twisty') go(id);
  };
  $('options').onclick = e => {
    const row = e.target.closest('[data-id]');
    if (row && !e.target.closest('button, input')) select(+row.dataset.id);
  };
  document.addEventListener('keydown', e => {
    const row = e.target;
    if (!row.matches?.('.menu, .option')) return;
    if (e.key === 'Enter' || e.key === ' ') { row.click(); e.preventDefault(); }
    const next = e.key === 'ArrowDown' ? row.nextElementSibling : e.key === 'ArrowUp' ? row.previousElementSibling : null;
    if (next) { next.focus(); e.preventDefault(); }
    if (row.matches('.menu') && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
      const id = +row.dataset.menu;
      if (e.key === 'ArrowRight') open.add(id); else open.delete(id);
      remember();
      drawMenus();
    }
  });
  let timer;
  $('search').oninput = () => { clearTimeout(timer); timer = setTimeout(drawOptions, 120); };
  $('all').onchange = () => { remember(); draw(); };

  window.addEventListener('message', ({ data: m }) => {
    if (m.type === 'init') {
      ({ nodes, states } = m);
      children = nodes.map(() => []);
      nodes.forEach((n, id) => {
        if (n.parent >= 0) children[n.parent].push(id);
        // An option can be defined in several places; prefer one that can be shown.
        if (n.name && n.prompt && (!byName.has(n.name) || (visible(id) && !visible(byName.get(n.name))))) byName.set(n.name, id);
      });
      if (!nodes[menu]) menu = 0;
      draw();
      if (m.reveal) reveal(m.reveal);
    } else if (m.type === 'update') {
      m.states.forEach(s => { states[s[0]] = s; });
      draw();
      if (selected >= 0) vscode.postMessage({ type: 'info', id: selected });
    } else if (m.type === 'review') {
      ({ review, saved: reviewSaved } = m);
      if (reviewShown && !review?.options.length) {
        reviewShown = false;
        $('details').replaceChildren();
        if (selected >= 0) vscode.postMessage({ type: 'info', id: selected });
      }
      drawSummary();
      if (reviewShown) drawReview();
    } else if (m.type === 'info' && m.id === selected && !reviewShown) {
      info = m.info;
      drawDetails(m.id, info);
    } else if (m.type === 'files' && m.id === selected) {
      files = m;
      if (info && !reviewShown) {
        const top = $('details').scrollTop;
        drawDetails(m.id, info);
        $('details').scrollTop = top;
      }
    } else if (m.type === 'reveal') {
      reveal(m.name);
    } else if (m.type === 'error') {
      $('error').textContent = m.message;
    }
  });
  vscode.postMessage({ type: 'ready' });
})();
