// ==UserScript==
// @name         Vaultwarden: Export entry as Send (prefill only)
// @namespace    local.vaultwarden.export-as-send
// @version      0.2.4
// @description  Adds an "Export as Send" button to the vault item view dialog. Opens the New Send dialog with the entry's details prefilled. Nothing is saved until you click Save yourself.
// @match        https://vault.townemillwork.ca/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(() => {
  'use strict';

  // ---------------------------------------------------------------------------
  // CONFIG: everything that depends on the web vault's UI lives here.
  // Label patterns assume an English UI.
  // ---------------------------------------------------------------------------
  const CONFIG = {
    buttonText: 'Export as Send', // tooltip / accessible name of the icon button
    // The Export button is inserted just before the Archive icon button in the item footer.
    archiveButtonSelector: 'button[biticonbutton="bwi-archive"], button[aria-label="Archive"]',
    iconClass: 'bwi-send', // Bitwarden icon-font class for the Send paper airplane
    sendsRoute: '#/sends',

    // Labels that identify a vault item dialog (view or edit).
    itemFieldLabels:
      /^(item name|username|password|website|uri|notes?|card number|cardholder name|security code|email)$/i,

    // The item's name is shown in a heading in the view dialog.
    itemNameSelector: '[data-testid="item-name"]',
    // Fallback if the heading isn't found: a labelled field.
    itemNameLabel: /^(item name|name)$/i,

    // The Notes field gets a blank line before and after it in the Send text.
    notesLabel: /^notes?$/i,

    // Fields in the item view that should NOT be copied (TOTP codes expire in seconds).
    excludeLabels: [/verification code/i, /totp/i, /authenticator/i],

    // New Send page / dialog.
    newSendButtonText: /^new( send)?$/i,
    textTypeMenuText: /^text$/i,
    sendNameLabel: /^(send )?name$/i, // panel label is "Send name"
    sendTextLabel: /^text( to share)?$/i, // docs call this field "Text to share"
    sendHideTextLabel: /hide.*text/i, // "When accessing the Send, hide the text by default"
    hideTextByDefault: true,

    saveButtonText: /^save$/i,
    closeButtonSelector:
      'button[aria-label="Close"], button[title="Close"], [bitdialogclose], button[bitdialogclose]',

    // Timing (ms)
    pollInterval: 500,
    settleDelay: 350,

    // true => logs label names and element types (never values) to the console.
    debug: false,
  };

  const BUTTON_ATTR = 'data-export-as-send';

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------
  const log = (...a) => CONFIG.debug && console.log('[export-as-send]', ...a);
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const isVisible = (el) => el.getClientRects().length > 0;

  async function waitFor(fn, timeout = 4000, interval = 100) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const v = fn();
      if (v) return v;
      await sleep(interval);
    }
    return null;
  }

  function cleanLabel(s) {
    return norm(s).replace(/\*/g, '').replace(/\(required\)/i, '').trim();
  }

  function labelFor(el) {
    if (el.labels && el.labels[0]) return cleanLabel(el.labels[0].textContent);
    const aria = el.getAttribute('aria-label');
    if (aria) return cleanLabel(aria);
    const field = el.closest('bit-form-field');
    const lab = field && field.querySelector('bit-label, label');
    if (lab) return cleanLabel(lab.textContent);
    return cleanLabel(el.getAttribute('placeholder') || '');
  }

  function labelTexts(root) {
    return [...root.querySelectorAll('bit-label, label')].map((l) => cleanLabel(l.textContent));
  }

  function controlByLabel(root, re, selector = 'input, textarea') {
    return [...root.querySelectorAll(selector)].find((el) => re.test(labelFor(el))) || null;
  }

  function findButton(re, root = document, visibleOnly = true) {
    return (
      [...root.querySelectorAll('button, a[role="button"]')].find(
        (b) => re.test(norm(b.textContent)) && (!visibleOnly || isVisible(b))
      ) || null
    );
  }

  // Sets a value in a way Angular's form model notices.
  function setValue(el, value) {
    const proto =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
  }

  // Simulates real typing (focus, select all, insertText). Angular forms treat this
  // like user input; falls back to the native-setter approach if it doesn't stick.
  function typeInto(el, value) {
    try {
      el.focus();
      if (typeof el.select === 'function') el.select();
      document.execCommand('insertText', false, value);
    } catch (_) {
      /* fall through to setValue */
    }
    if (el.value !== value) setValue(el, value);
  }

  // The dialog may finish initialising after it appears and reset its form,
  // wiping what we typed. Re-apply until the value survives two checks in a row.
  async function fillStable(getEl, value, maxTries = 12) {
    let stable = 0;
    for (let i = 0; i < maxTries; i++) {
      const el = getEl();
      if (el) {
        if (el.value !== value) {
          typeInto(el, value);
          stable = 0;
        } else {
          stable++;
        }
        if (stable >= 2) return true;
      }
      await sleep(250);
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Dialog detection
  // ---------------------------------------------------------------------------
  function allDialogs() {
    return document.querySelectorAll('[role="dialog"], bit-dialog');
  }

  // Item dialog in view mode: shows item fields and has no visible Save button.
  function isItemViewDialog(dlg) {
    if (findButton(CONFIG.saveButtonText, dlg)) return false; // edit mode
    return labelTexts(dlg).some((t) => CONFIG.itemFieldLabels.test(t));
  }

  function isSendDialog(dlg) {
    return !!(
      controlByLabel(dlg, CONFIG.sendNameLabel) &&
      (controlByLabel(dlg, CONFIG.sendTextLabel) || dlg.querySelector('textarea'))
    );
  }

  // ---------------------------------------------------------------------------
  // Scrape the entry
  // ---------------------------------------------------------------------------
  function scrapeEntry(dlg) {
    const lines = [];
    let itemName = '';
    let site = '';
    const seen = new Set();

    const nameEl = dlg.querySelector(CONFIG.itemNameSelector);
    if (nameEl) itemName = norm(nameEl.textContent);

    const add = (label, value) => {
      if (!label || !value) return;
      if (CONFIG.excludeLabels.some((re) => re.test(label))) return;
      if (CONFIG.itemNameLabel.test(label) && !itemName) itemName = value;
      if (/^(website|uri)$/i.test(label) && !site) site = value;
      const key = label + '\u0000' + value;
      if (seen.has(key)) return;
      seen.add(key);
      const line = value.includes('\n') ? `${label}:\n${value}` : `${label}: ${value}`;
      // Blank line before and after the Notes block.
      lines.push(CONFIG.notesLabel.test(label) ? `\n${line}\n` : line);
    };

    // Pass 1: real form controls (read-only inputs/textareas, incl. masked passwords).
    const controls = [...dlg.querySelectorAll('input, textarea')].filter((el) => {
      const t = (el.getAttribute('type') || 'text').toLowerCase();
      return !['checkbox', 'radio', 'hidden', 'search', 'button', 'submit'].includes(t);
    });
    for (const el of controls) {
      const label = labelFor(el);
      log('control:', label || '(no label)', el.tagName.toLowerCase(), el.type);
      add(label, el.value);
    }

    // Pass 2: fields rendered as plain text instead of inputs.
    dlg.querySelectorAll('bit-form-field').forEach((field) => {
      if (field.querySelector('input, textarea')) return;
      const lab = field.querySelector('bit-label, label');
      if (!lab) return;
      const label = cleanLabel(lab.textContent);
      const value = norm(field.textContent.replace(lab.textContent, ''));
      log('text field:', label);
      add(label, value);
    });

    if (!itemName && site) {
      try {
        itemName = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(site) ? site : 'https://' + site).hostname;
      } catch (_) {
        itemName = site;
      }
    }

    return { itemName, text: lines.join('\n').replace(/^\n+|\n+$/g, '') };
  }

  // ---------------------------------------------------------------------------
  // Export flow
  // ---------------------------------------------------------------------------
  async function exportAsSend(dlg, btn) {
    btn.disabled = true;
    btn.style.opacity = '0.5';

    let itemName = '';
    let text = '';
    let currentStep = 'scrape entry';
    const step = (s) => {
      currentStep = s;
      console.log('[export-as-send] step:', s); // step names only, never values
    };
    try {
      ({ itemName, text } = scrapeEntry(dlg));
      if (!text) {
        alert('Export as Send: no fields found in this dialog. Run exportAsSendDebug() in the console.');
        return;
      }

      // 1. Close the item dialog.
      step('close item dialog');
      const closeBtn = dlg.querySelector(CONFIG.closeButtonSelector);
      if (closeBtn) closeBtn.click();
      else dlg.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await waitFor(() => !document.contains(dlg), 2500);

      // 2. Go to the Send page.
      step('navigate to Sends');
      location.hash = CONFIG.sendsRoute;
      await sleep(400);

      // 3. Click "New (Send)".
      step('click New');
      const newBtn = await waitFor(() => findButton(CONFIG.newSendButtonText), 5000);
      if (!newBtn) throw new Error('Could not find the New Send button.');
      newBtn.click();

      // 4. The dialog opens directly, or a menu asks for the Send type first.
      step('open New Send panel');
      let menuClickedAt = 0;
      const sendDialog = await waitFor(
        () => {
          const d = [...allDialogs()].find(isSendDialog);
          if (d) return d;
          const item = [...document.querySelectorAll('[role="menuitem"], [bitmenuitem]')].find(
            (m) => CONFIG.textTypeMenuText.test(norm(m.textContent))
          );
          // Click the Text entry once (not on every poll, which could reopen the panel).
          if (item && Date.now() - menuClickedAt > 2500) {
            menuClickedAt = Date.now();
            item.click();
          }
          return null;
        },
        5000,
        150
      );
      if (!sendDialog) throw new Error('The New Send dialog did not open.');

      // 5. Let the dialog finish initialising, then fill (and keep filling until it sticks).
      step('fill Send fields');
      await sleep(CONFIG.settleDelay);

      const getName = () => {
        const d = [...allDialogs()].find(isSendDialog) || sendDialog;
        return (
          controlByLabel(d, CONFIG.sendNameLabel) ||
          d.querySelector('input[type="text"], input:not([type])')
        );
      };
      const getText = () => {
        const d = [...allDialogs()].find(isSendDialog) || sendDialog;
        return controlByLabel(d, CONFIG.sendTextLabel, 'textarea, input') || d.querySelector('textarea');
      };

      const nameValue = itemName || 'Vault entry';
      const nameOk = await fillStable(getName, nameValue);
      const textOk = await fillStable(getText, text);
      if (!nameOk || !textOk) {
        // Describe what happened without revealing any values.
        const info = (getEl, expected) => {
          const el = getEl();
          return el ? `found, value length ${el.value.length} of ${expected.length}` : 'control not found';
        };
        throw new Error(
          'The Send panel did not keep the prefilled ' +
            [!nameOk && 'name', !textOk && 'text'].filter(Boolean).join(' and ') +
            ` (name: ${info(getName, nameValue)}; text: ${info(getText, text)}).`
        );
      }

      if (CONFIG.hideTextByDefault) {
        const d = [...allDialogs()].find(isSendDialog) || sendDialog;
        const cb = controlByLabel(d, CONFIG.sendHideTextLabel, 'input[type="checkbox"]');
        if (cb && !cb.checked) cb.click();
      }
      step('done (nothing saved)');
      // Not saved on purpose: set expiration, password, max uses etc. yourself.
    } catch (err) {
      console.error('[export-as-send] failed at step "' + currentStep + '":', err.message);
      alert('Export as Send failed at step "' + currentStep + '": ' + err.message);
    } finally {
      text = itemName = null; // don't keep plaintext around
      btn.disabled = false;
      btn.style.opacity = '';
    }
  }

  // ---------------------------------------------------------------------------
  // Button injection (observer + polling fallback)
  // ---------------------------------------------------------------------------
  // Where the button goes: right before the Archive icon button; otherwise at the
  // start of the footer's right-hand button group; otherwise at the end of the footer.
  function findAnchor(dlg) {
    const footer = dlg.querySelector('bit-dialog-footer, [bitdialogfooter], footer');
    if (!footer) return null;
    const archive = footer.querySelector(CONFIG.archiveButtonSelector);
    if (archive) return { parent: archive.parentElement, before: archive, archive };
    const right = footer.querySelector('.tw-ml-auto');
    if (right) return { parent: right, before: right.firstElementChild, archive: null };
    return { parent: footer, before: null, archive: null };
  }

  function createButton(archive) {
    let btn;
    if (archive) {
      // Clone the Archive icon button so size, colours and hover states match exactly.
      btn = archive.cloneNode(true);
      btn.removeAttribute('disabled');
      btn.setAttribute('biticonbutton', CONFIG.iconClass);
      const icon = btn.querySelector('i.bwi') || btn.querySelector('i');
      if (icon) {
        icon.className = icon.className.replace(/\bbwi-[\w-]+\b/g, '').trim();
        icon.classList.add('bwi', CONFIG.iconClass);
      }
    } else {
      btn = document.createElement('button');
      btn.style.cssText =
        'width:40px;height:40px;margin-right:4px;border:0;border-radius:12px;' +
        'background:transparent;color:inherit;font-size:24px;cursor:pointer;';
      btn.innerHTML = `<i aria-hidden="true" class="bwi ${CONFIG.iconClass}"></i>`;
    }
    btn.type = 'button';
    btn.setAttribute(BUTTON_ATTR, '1');
    btn.setAttribute('aria-label', CONFIG.buttonText);
    btn.setAttribute('title', CONFIG.buttonText);
    return btn;
  }

  // Inserts or repositions the button; returns false if the footer isn't rendered yet.
  function placeButton(dlg, btn) {
    const anchor = findAnchor(dlg);
    if (!anchor) return false;
    if (btn.parentElement === anchor.parent && btn.nextElementSibling === anchor.before) return true;
    anchor.parent.insertBefore(btn, anchor.before);
    return true;
  }

  function injectButton(dlg) {
    const anchor = findAnchor(dlg);
    if (!anchor) return; // footer not rendered yet; the next poll retries
    const btn = createButton(anchor.archive);
    btn.addEventListener('click', () => exportAsSend(dlg, btn));
    placeButton(dlg, btn);
  }

  function scan() {
    allDialogs().forEach((dlg) => {
      const existing = dlg.querySelector(`[${BUTTON_ATTR}]`);
      const view = isItemViewDialog(dlg);
      if (view && !existing) injectButton(dlg);
      else if (view && existing) placeButton(dlg, existing); // keep it beside Archive
      else if (!view && existing) existing.remove(); // e.g. switched to edit mode
    });
  }

  let scheduled = false;
  new MutationObserver(() => {
    if (!scheduled) {
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        scan();
      });
    }
  }).observe(document.body, { childList: true, subtree: true });
  setInterval(scan, CONFIG.pollInterval);

  // ---------------------------------------------------------------------------
  // Debug: run exportAsSendDebug() in the browser console with a dialog open.
  // Prints structure only (labels, element types, flags). It never prints field
  // values. Skim it before sharing, since labels can include custom field names.
  // ---------------------------------------------------------------------------
  window.exportAsSendDebug = () => {
    const out = [...allDialogs()].map((d, i) => ({
      index: i,
      tag: d.tagName.toLowerCase(),
      role: d.getAttribute('role'),
      id: d.id || null,
      classes: [...d.classList].slice(0, 8),
      looksLikeItemView: isItemViewDialog(d),
      looksLikeSendDialog: isSendDialog(d),
      hasVisibleSaveButton: !!findButton(CONFIG.saveButtonText, d),
      hasInjectedButton: !!d.querySelector(`[${BUTTON_ATTR}]`),
      headings: [...d.querySelectorAll('h1, h2, h3, h4, [bitdialogtitle], bit-dialog-title')]
        .map((h) => norm(h.textContent).slice(0, 60)),
      labels: labelTexts(d),
      controls: [...d.querySelectorAll('input, textarea, select')].map((el) => ({
        tag: el.tagName.toLowerCase(),
        type: el.type || null,
        readonly: el.readOnly || false,
        disabled: el.disabled || false,
        label: labelFor(el),
        hasValue: !!el.value,
      })),
      buttons: [...d.querySelectorAll('button, a[role="button"]')].map((b) => ({
        text: norm(b.getAttribute('aria-label') || b.textContent).slice(0, 40),
        visible: isVisible(b),
      })),
      footerFound: !!d.querySelector('bit-dialog-footer, [bitdialogfooter], footer'),
    }));
    console.log(JSON.stringify(out, null, 1));
    return out;
  };
})();
