// Keyboard navigation, dynamic ARIA labels, focus restoration, and live announcements layered onto
// the bench without changing simulation or renderer code.
import { $, announce } from './ui.js';

const ready = () => {
  const doc = document.documentElement, body = document.body;
  const bench = $('bench');
  const projectBtn = $('project'), speedBtn = $('speed'), countBtn = $('count'), langBtn = $('lang'), runBtn = $('run'), buildBtn = $('build');
  const lightBtn = $('light'), roomPop = $('room'), signalsEl = $('signals'), inspectorEl = $('inspector'), notesEl = $('notes');
  const boardsEl = $('boards'), gripEl = $('grip'), foldEl = $('fold'), wipeBtn = $('wipe');

  // ---- skip link: jump directly to the parts shelf (or Add ESP32 when empty)
  $('skip-to-parts')?.addEventListener('click', () => {
    const empty = $('empty');
    if (empty && !empty.hidden) { $('first')?.focus(); return; }
    const first = [...document.querySelectorAll('#shelf button:not([hidden]):not(:disabled)')][0];
    if (first) first.focus();
    else bench?.focus();
  });

  // ---- track last focused non-modal control for focus restoration on dialogs and drawer
  let lastFocused = null;
  document.addEventListener('focusin', e => {
    const t = e.target;
    if (t instanceof HTMLElement && !t.closest('dialog, [popover]')) lastFocused = t;
  }, true);

  const restoreFocus = (target, fallback = bench) => {
    queueMicrotask(() => {
      const cur = document.activeElement;
      if (cur && cur !== document.body && cur !== document.documentElement) return;
      const pick = [target, fallback].find(el => el?.isConnected && el.offsetParent !== null && !el.disabled && !el.hidden);
      pick?.focus();
    });
  };

  // ---- room popover (light & sound): aria-expanded, focus entry, focus return
  if (lightBtn && roomPop) {
    let roomOpener = null;
    const onClosed = () => {
      lightBtn.ariaExpanded = 'false';
      if (roomOpener && (document.activeElement === document.body || roomPop.contains(document.activeElement))) {
        const back = roomOpener;
        roomOpener = null;
        restoreFocus(back, lightBtn);
      }
    };
    roomPop.addEventListener('beforetoggle', e => {
      lightBtn.ariaExpanded = String(e.newState === 'open');
    });
    roomPop.addEventListener('toggle', e => {
      if (e.newState === 'open') {
        lightBtn.ariaExpanded = 'true';
        roomOpener = lastFocused && lastFocused !== document.body ? lastFocused : lightBtn;
        queueMicrotask(() => ($('daylight') || roomPop).focus());
      } else {
        onClosed();
      }
    });
    roomPop.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); roomPop.hidePopover(); onClosed(); }
    });
  }

  // ---- dialogs (#create, #arduino): initial focus & focus return
  for (const [id, firstId] of [['create', 'create-name'], ['arduino', 'wanted']]) {
    const dlg = $(id);
    if (!dlg) continue;
    let opener = null;
    const origShowModal = dlg.showModal.bind(dlg);
    dlg.showModal = () => {
      opener = lastFocused && lastFocused !== document.body ? lastFocused : null;
      origShowModal();
      const first = $(firstId);
      if (first) queueMicrotask(() => { first.focus(); if (firstId === 'create-name') first.select(); });
    };
    dlg.addEventListener('close', () => {
      const target = opener;
      opener = null;
      restoreFocus(target, bench);
    });
  }

  // ---- keep splitter ARIA values synchronized with CSS vars and viewport size
  const syncSeparators = () => {
    const cs = getComputedStyle(doc);
    if (gripEl) {
      const now = Math.round(parseFloat(cs.getPropertyValue('--sheet')) || 460);
      const max = Math.round(innerWidth * 0.6);
      gripEl.setAttribute('aria-valuemin', '340');
      gripEl.setAttribute('aria-valuemax', String(Math.max(340, max)));
      gripEl.setAttribute('aria-valuenow', String(now));
      gripEl.setAttribute('aria-valuetext', `${now} pixels`);
    }
    if (foldEl) {
      const now = Math.round(parseFloat(cs.getPropertyValue('--console')) || 190);
      const max = Math.round(innerHeight * 0.6);
      foldEl.setAttribute('aria-valuemin', '90');
      foldEl.setAttribute('aria-valuemax', String(Math.max(90, max)));
      foldEl.setAttribute('aria-valuenow', String(now));
      foldEl.setAttribute('aria-valuetext', `${now} pixels`);
    }
  };
  syncSeparators();
  addEventListener('resize', syncSeparators);
  new MutationObserver(syncSeparators).observe(doc, { attributes: true, attributeFilter: ['style'] });

  // ---- roving tabindex + Arrow/Home/End keys for tablists (#boards and #signals)
  const syncTablist = list => {
    if (!list) return;
    const tabs = [...list.querySelectorAll('[role="tab"]')];
    if (!tabs.length) return;
    const selected = tabs.find(t => t.getAttribute('aria-selected') === 'true') || tabs[0];
    for (const t of tabs) {
      if (t.tagName === 'BUTTON' && !t.hasAttribute('type')) t.type = 'button';
      if (list === boardsEl) t.setAttribute('aria-controls', 'work');
      t.tabIndex = t === selected ? 0 : -1;
    }
  };
  const wireTablist = (list, { allowRename = false } = {}) => {
    if (!list) return;
    syncTablist(list);
    new MutationObserver(() => syncTablist(list)).observe(list, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-selected'] });
    list.addEventListener('keydown', e => {
      const tabs = [...list.querySelectorAll('[role="tab"]:not([hidden]):not(:disabled)')];
      const idx = tabs.indexOf(e.target);
      if (idx < 0 || !tabs.length) return;
      if (allowRename && e.key === 'F2') {
        e.preventDefault();
        e.target.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        return;
      }
      let next = -1;
      if (e.key === 'ArrowRight') next = (idx + 1) % tabs.length;
      else if (e.key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = tabs.length - 1;
      if (next < 0) return;
      e.preventDefault();
      tabs[next].focus();
      tabs[next].click();
    });
  };
  wireTablist(boardsEl, { allowRename: true });
  wireTablist(signalsEl?.querySelector('[role="tablist"]'));

  // ---- signals drawer open/close focus restoration & announcements
  let signalsOpener = null, wasSignalsHidden = signalsEl?.hidden ?? true;
  if (signalsEl) {
    new MutationObserver(() => {
      const hidden = signalsEl.hidden;
      if (hidden === wasSignalsHidden) return;
      wasSignalsHidden = hidden;
      if (!hidden) {
        signalsOpener = lastFocused && lastFocused !== document.body && !signalsEl.contains(lastFocused) ? lastFocused : document.querySelector('#shelf .more:last-child');
        announce('Signals opened');
        queueMicrotask(() => {
          const activeTab = signalsEl.querySelector('[role="tab"][aria-selected="true"]') || signalsEl.querySelector('[role="tab"]');
          if (!signalsEl.contains(document.activeElement)) activeTab?.focus();
        });
      } else {
        announce('Signals closed');
        const target = signalsOpener;
        signalsOpener = null;
        if (document.activeElement === document.body || signalsEl.contains(document.activeElement)) {
          restoreFocus(target, document.querySelector('#shelf button[aria-controls="signals"]') || bench);
        }
      }
    }).observe(signalsEl, { attributes: true, attributeFilter: ['hidden'] });
  }

  // ---- inspector swatches keyboard navigation (roving tabindex + arrows) & part announcements
  let lastInspectorTitle = '';
  const enhanceInspector = () => {
    if (!inspectorEl) return;
    if (inspectorEl.hidden) { lastInspectorTitle = ''; return; }
    for (const group of inspectorEl.querySelectorAll('[role="radiogroup"]')) {
      if (!group.getAttribute('aria-label')) {
        const heading = inspectorEl.querySelector('h2')?.textContent?.trim();
        group.setAttribute('aria-label', heading === 'Wire' ? 'Wire color' : 'Preset color');
      }
      const radios = [...group.querySelectorAll('[role="radio"]')];
      const checked = radios.find(r => r.getAttribute('aria-checked') === 'true') || radios[0];
      for (const r of radios) {
        if (r.tagName === 'BUTTON' && !r.hasAttribute('type')) r.type = 'button';
        r.tabIndex = r === checked ? 0 : -1;
      }
      if (!group.dataset.a11yWired) {
        group.dataset.a11yWired = '1';
        group.addEventListener('keydown', e => {
          const all = [...group.querySelectorAll('[role="radio"]')];
          const idx = all.indexOf(e.target);
          if (idx < 0 || !all.length) return;
          let next = -1;
          if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (idx + 1) % all.length;
          else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (idx - 1 + all.length) % all.length;
          else if (e.key === 'Home') next = 0;
          else if (e.key === 'End') next = all.length - 1;
          if (next < 0) return;
          e.preventDefault();
          const label = all[next].getAttribute('aria-label');
          const picked = all[next];
          picked.click();
          const focusLive = () => {
            if (picked.isConnected) {
              all.forEach((r, i) => { r.tabIndex = i === next ? 0 : -1; });
              picked.focus();
              return;
            }
            const live = [...inspectorEl.querySelectorAll('[role="radio"]')].find(r => r.getAttribute('aria-label') === label);
            if (live) live.focus();
          };
          focusLive();
          queueMicrotask(focusLive);
        });
      }
    }
    const kind = inspectorEl.querySelector('h2')?.textContent?.trim() || '';
    const partName = inspectorEl.querySelector('.name')?.textContent?.trim() || '';
    const sig = partName ? `${kind} ${partName}` : kind;
    if (sig && sig !== lastInspectorTitle) {
      lastInspectorTitle = sig;
      announce(`Selected ${sig}`);
    }
  };
  if (inspectorEl) {
    let innerObserver = null;
    const attachInner = () => {
      const inner = inspectorEl.querySelector('.in');
      if (!inner || innerObserver) return;
      innerObserver = new MutationObserver(enhanceInspector);
      innerObserver.observe(inner, { childList: true });
    };
    new MutationObserver(() => {
      attachInner();
      enhanceInspector();
    }).observe(inspectorEl, { attributes: true, attributeFilter: ['hidden'], childList: true });
    attachInner();
    enhanceInspector();
  }

  // ---- dynamic accessible labels and state announcements
  let booted = false;
  setTimeout(() => { booted = true; }, 800);

  let prevProject = '';
  const syncProject = () => {
    const name = projectBtn?.querySelector('span')?.textContent?.trim() || '';
    const label = name ? `Project: ${name}` : 'Projects';
    if (projectBtn && projectBtn.ariaLabel !== label) projectBtn.ariaLabel = label;
    if (booted && prevProject && name && name !== prevProject) announce(`Opened project ${name}`);
    prevProject = name;
  };
  if (projectBtn) {
    new MutationObserver(syncProject).observe(projectBtn, { childList: true, subtree: true, characterData: true });
    syncProject();
  }

  let prevSpeed = '';
  const syncSpeed = () => {
    const text = speedBtn?.textContent?.trim() || '';
    if (speedBtn && text) speedBtn.ariaLabel = `Simulation speed: ${text}`;
    if (booted && prevSpeed && text && text !== prevSpeed) announce(`Simulation speed ${text}`);
    prevSpeed = text;
  };
  if (speedBtn) {
    new MutationObserver(syncSpeed).observe(speedBtn, { childList: true, characterData: true, subtree: true });
    syncSpeed();
  }

  const syncCount = () => {
    if (!countBtn) return;
    const n = countBtn.lastChild?.textContent?.trim() || '';
    const expanded = countBtn.ariaExpanded === 'true';
    const word = n === '1' ? 'item needs' : 'items need';
    countBtn.ariaLabel = n ? `${n} ${word} attention, ${expanded ? 'hide' : 'show'} list` : 'Attention items';
  };
  if (countBtn) {
    new MutationObserver(syncCount).observe(countBtn, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['aria-expanded', 'hidden'] });
    syncCount();
  }

  let prevLang = '';
  const syncLang = () => {
    const text = langBtn?.firstChild?.textContent?.trim() || '';
    if (langBtn && text) langBtn.ariaLabel = `Board language: ${text}`;
    if (booted && prevLang && text && text !== prevLang) announce(`Language set to ${text}`);
    prevLang = text;
  };
  if (langBtn) {
    new MutationObserver(syncLang).observe(langBtn, { childList: true, subtree: true, characterData: true });
    syncLang();
  }

  let prevRun = runBtn?.ariaLabel || '';
  if (runBtn) {
    new MutationObserver(() => {
      const next = runBtn.ariaLabel || '';
      if (booted && next && next !== prevRun) announce(next === 'Run' ? 'Simulation paused' : 'Simulation running');
      prevRun = next;
    }).observe(runBtn, { attributes: true, attributeFilter: ['aria-label'] });
  }

  let prevBuild = '';
  if (buildBtn) {
    new MutationObserver(() => {
      const text = buildBtn.textContent?.trim() || '';
      if (booted && text && text !== prevBuild) {
        if (text === 'Building') announce('Build started');
        else if (prevBuild === 'Building' && text === 'Upload') announce('Build finished');
      }
      prevBuild = text;
    }).observe(buildBtn, { childList: true, characterData: true, subtree: true });
  }

  // ---- announce only newly added faults/notices (avoid re-reading entire list)
  const seenNotes = new Set();
  const syncNotes = () => {
    if (!notesEl) return;
    const current = new Set();
    let newestBad = '', newestPolite = '';
    for (const li of notesEl.children) {
      const text = li.textContent?.trim() || '';
      if (!text) continue;
      current.add(text);
      if (booted && !seenNotes.has(text)) {
        if (li.querySelector('.bad')) newestBad = text;
        else newestPolite = text;
      }
    }
    seenNotes.clear();
    for (const t of current) seenNotes.add(t);
    if (newestBad) announce(newestBad, true);
    else if (newestPolite) announce(newestPolite, false);
  };
  if (notesEl) {
    new MutationObserver(syncNotes).observe(notesEl, { childList: true });
    syncNotes();
  }

  // ---- announce code sheet / bare mode transitions and avoid trapped focus when hiding controls
  let wasWide = body.classList.contains('wide'), wasBare = body.classList.contains('bare');
  new MutationObserver(() => {
    const isWide = body.classList.contains('wide'), isBare = body.classList.contains('bare');
    if (isWide !== wasWide) {
      wasWide = isWide;
      if (booted) announce(isWide ? 'Code panel shown' : 'Code panel hidden');
    }
    if (isBare !== wasBare) {
      wasBare = isBare;
      if (isBare) {
        if (document.activeElement && document.activeElement !== bench && document.activeElement !== document.body) bench?.focus();
        announce('Controls hidden. Press H or Escape to bring them back.');
      } else if (booted) {
        announce('Controls shown');
      }
    }
  }).observe(body, { attributes: true, attributeFilter: ['class'] });

  // ---- scope hold button announcement
  const holdBtn = document.querySelector('#scope .hold');
  if (holdBtn) {
    let wasHeld = holdBtn.getAttribute('aria-pressed') === 'true';
    new MutationObserver(() => {
      const held = holdBtn.getAttribute('aria-pressed') === 'true';
      if (held !== wasHeld) { wasHeld = held; if (booted) announce(held ? 'Scope held' : 'Scope live'); }
    }).observe(holdBtn, { attributes: true, attributeFilter: ['aria-pressed'] });
  }

  // ---- wipe button announcement
  wipeBtn?.addEventListener('click', () => announce('Serial output cleared'));
};

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready, { once: true });
else ready();
