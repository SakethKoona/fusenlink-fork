/**
 * AI & data extraction engine actions.
 */
import * as DomOps from '../dom-ops.js';
import { sendMessage } from '../../shared/storage.js';
import { MSG } from '../../shared/messages.js';
import { showPrompt } from '../../ui/ai-panel.js';

export function extract(step, engine) {
  const data = {};
  const selectors = step.selectors || {};
  const scopeEl = step.scopeElement ? engine._resolve(step.scopeElement) : null;

  for (const [fieldName, fieldDef] of Object.entries(selectors)) {
    const opts = scopeEl ? { scopeElement: scopeEl } : {};
    if (fieldDef.multiple) {
      const elements = engine.resolver.findAll(fieldDef.selector, opts);
      data[fieldName] = elements.map(el => engine._extractAttribute(el, fieldDef.attribute));
    } else {
      const el = engine.resolver.findOne(fieldDef.selector, opts);
      data[fieldName] = el ? engine._extractAttribute(el, fieldDef.attribute) : null;
    }
  }

  if (step.var) engine.vars[step.var] = data;
}

export function extractAll(step, engine) {
  const containers = engine.resolver.findAll(step.containerSelector);
  // Optional cap: if step.limit is set, only extract the first N containers.
  // Used by inbox-analysis to keep the AI prompt small (top-N most recent
  // conversations) rather than classifying the entire 100+ inbox.
  const limit = engine._resolve(step.limit);
  const cap = (typeof limit === 'number' && limit > 0) ? Math.min(containers.length, limit) : containers.length;
  const items = [];

  for (let i = 0; i < cap; i++) {
    const container = containers[i];
    const item = {};
    for (const [fieldName, fieldDef] of Object.entries(step.fields || {})) {
      // Bug 10: support multi-value fields. Without this, multi-valued
      // LinkedIn data (e.g., a list of skills/positions per card) collapses
      // to the first match per field.
      if (fieldDef.multiple) {
        const els = engine.resolver.findAll(fieldDef.childSelector, { scopeElement: container });
        if (fieldDef.attribute === 'exists') {
          item[fieldName] = els.map(() => true);
        } else {
          item[fieldName] = els.map(el => engine._extractAttribute(el, fieldDef.attribute));
        }
      } else {
        const el = engine.resolver.findOne(fieldDef.childSelector, { scopeElement: container });
        if (fieldDef.attribute === 'exists') {
          item[fieldName] = el !== null;
        } else {
          item[fieldName] = el ? engine._extractAttribute(el, fieldDef.attribute) : null;
        }
      }
    }
    items.push(item);
  }

  if (step.var) engine.vars[step.var] = items;
}

export async function aiCall(step, engine, Overlay) {
  Overlay.updateStatus('Thinking...');
  const input = engine._resolve(step.input);
  const response = await sendMessage({
    action: MSG.AI_REQUEST,
    aiType: step.aiType,
    input,
    systemPrompt: step.systemPrompt,
    userContext: engine._resolve(step.userContext)
  });

  if (response?.error) {
    const isConnectionError = response.error.includes('ECONNREFUSED') ||
                              response.error.includes('abort') ||
                              response.error.includes('fetch');
    const hint = isConnectionError
      ? 'AI provider unreachable. Check Settings > AI Configuration.'
      : `AI error: ${response.error}`;
    Overlay.updateStatus(hint);
    console.error('aiCall error:', response.error);
    if (step.var) engine.vars[step.var] = { error: response.error };
    // Bug 1: a single AI hiccup in a forEach used to abort the entire bulk run.
    // Default behavior is now: throw OUTSIDE loops, swallow INSIDE loops so
    // bulk runs continue past transient errors. Authors can override:
    //   breakOnError: true  -> always throw
    //   breakOnError: false -> never throw
    const insideLoop = (engine._loopDepth || 0) > 0;
    const shouldThrow = step.breakOnError === true ||
                        (step.breakOnError !== false && !insideLoop);
    if (shouldThrow) {
      throw new Error(`aiCall failed: ${response.error}`);
    }
  } else if (step.var) {
    engine.vars[step.var] = response?.parsed || response?.content || response;
  }
}

export async function storeData(step, engine) {
  const data = engine._resolve(step.data);
  // Bug 23: tag each persisted item with the current engine runId so rows
  // can be correlated back to the engine run that created them. Both array
  // and object shapes are supported.
  const runId = engine && engine._runId ? engine._runId : null;
  let tagged = data;
  if (runId != null) {
    if (Array.isArray(data)) {
      tagged = data.map(item =>
        (item && typeof item === 'object' && !Array.isArray(item))
          ? { ...item, runId }
          : item
      );
    } else if (data && typeof data === 'object') {
      tagged = { ...data, runId };
    }
  }
  await sendMessage({
    action: MSG.STORE_DATA,
    collection: step.collection,
    data: tagged,
    options: { mergeKey: step.mergeKey }
  });
}

export async function navigate(step, engine) {
  const url = engine._resolve(step.url);
  if (!url) return;

  const targetUrl = new URL(url, window.location.origin);
  const isSameOrigin = targetUrl.origin === window.location.origin;
  const newPath = targetUrl.pathname + targetUrl.search + targetUrl.hash;

  if (!isSameOrigin) {
    await sendMessage({ action: 'openTab', url: targetUrl.href });
    return;
  }

  // Default: hard navigation (correct, may flash). Opt in to softNavigate
  // for a SPA-style transition; falls back to hard nav if the page doesn't
  // actually move.
  if (step.softNavigate) {
    const beforeHref = window.location.href;
    try {
      history.pushState({}, '', newPath);
      window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
    } catch {
      window.location.assign(newPath);
      return;
    }
    if (step.waitFor) {
      await DomOps.delay(2000);
      const found = await DomOps.waitForElement(engine.resolver, step.waitFor, {
        maxAttempts: 20,
        intervalMs: 500
      });
      if (!found && window.location.href === beforeHref) {
        window.location.assign(newPath);
      }
    }
  } else {
    window.location.assign(newPath);
    if (step.waitFor) {
      // Hard nav reloads the page; the engine context dies. waitFor is moot
      // unless softNavigate is set. Document this with a warning if both
      // are present without softNavigate.
      console.warn('navigate: waitFor was set but softNavigate is false; the page will reload before waitFor can run');
    }
  }
}

export function getPageContent(step, engine) {
  const el = step.selector
    ? engine.resolver.findOne(step.selector)
    : document.body;
  if (step.var) {
    // innerText is preferred (layout-aware) but textContent as fallback (jsdom compat)
    engine.vars[step.var] = el ? (el.innerText || el.textContent || '').trim() : '';
  }
}

export async function prompt(step, engine) {
  const title = engine._resolve(step.title) || step.title || 'Confirm';
  const body = engine._resolve(step.body) || step.body || '';
  const options = step.options || ['OK', 'Cancel'];
  const result = await showPrompt({ title, body, options });
  // Editable prompts (draft-approval) resolve to { option, text }; plain prompts
  // resolve to the option label. Support both, and stash edited text in textVar.
  if (result && typeof result === 'object' && 'option' in result) {
    if (step.var) engine.vars[step.var] = result.option;
    if (step.textVar) engine.vars[step.textVar] = result.text;
  } else if (step.var) {
    engine.vars[step.var] = result;
  }
}

/**
 * Insert text into a contentEditable element using the modern InputEvent API.
 * Falls back gracefully from execCommand → InputEvent + DOM mutation so that
 * React/Vue synthetic onChange handlers fire correctly.
 *
 * @param {HTMLElement} el - A focused contenteditable element
 * @param {string} text - Single character or string to insert at the caret
 * @returns {boolean}
 */
function insertTextIntoContentEditable(el, text) {
  // The element may live in an iframe document; selection and execCommand must
  // run against ITS document/window or they silently operate on the top frame.
  const doc = el.ownerDocument || document;
  const win = doc.defaultView || window;
  el.focus();
  // Ensure a selection/caret exists at the end of the element
  const sel = win.getSelection();
  if (!sel.rangeCount) {
    const range = doc.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  }
  // Try execCommand first — still works on most Chromium versions and correctly
  // triggers React's synthetic event system.
  try {
    if (doc.execCommand && doc.execCommand('insertText', false, text)) {
      return true;
    }
  } catch { /* fall through to InputEvent approach */ }
  // Fallback: dispatch beforeinput + InputEvent + direct DOM mutation so that
  // frameworks listening to input events still receive the change.
  const dataTransfer = new DataTransfer();
  dataTransfer.setData('text/plain', text);
  el.dispatchEvent(new InputEvent('beforeinput', {
    inputType: 'insertText',
    data: text,
    dataTransfer,
    bubbles: true,
    cancelable: true
  }));
  // Direct DOM mutation at the current caret position
  const textNode = doc.createTextNode(text);
  if (sel.rangeCount > 0) {
    const range = sel.getRangeAt(0);
    range.deleteContents();
    range.insertNode(textNode);
    range.setStartAfter(textNode);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
  } else {
    el.appendChild(textNode);
  }
  el.dispatchEvent(new InputEvent('input', {
    inputType: 'insertText',
    data: text,
    dataTransfer,
    bubbles: true
  }));
  return true;
}

function readText(el) {
  return (el.innerText || el.textContent || '').trim();
}

/**
 * Wait until an editor's content stops changing on its own. LinkedIn restores a
 * saved server-side draft asynchronously AFTER the compose box appears in the
 * DOM, so typing as soon as the element exists races the restore — the draft
 * lands last and overwrites what we typed.
 */
async function waitForContentToSettle(el, { timeoutMs = 3000, intervalMs = 150 } = {}) {
  let previous = readText(el);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await DomOps.delay(intervalMs);
    const current = readText(el);
    if (current === previous) return;
    previous = current;
  }
}

/**
 * Empty a contenteditable THROUGH the editor's own command path. Select-all +
 * execCommand('delete') fires the events LinkedIn's editor listens to, so its
 * internal draft model actually empties; setting textContent = '' only mutates
 * the DOM and leaves the old draft in the model, where it reappears on send.
 */
async function clearContentEditable(el) {
  // Selection/execCommand must target the element's own document (iframe-safe).
  const doc = el.ownerDocument || document;
  const win = doc.defaultView || window;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const sel = win.getSelection();
      const range = doc.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
      if (!doc.execCommand('delete', false, null)) {
        el.textContent = '';
      }
    } catch {
      el.textContent = '';
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    await DomOps.delay(120);
    if (readText(el) === '') return true;
  }
  return readText(el) === '';
}

export async function typeText(step, engine) {
  const text = engine._resolve(step.text) || '';
  const opts = {};
  if (step.scope) opts.scope = step.scope;
  const el = step.selector
    ? engine.resolver.findOne(step.selector, opts)
    : engine._resolve(step.element);

  if (!el) {
    const iframeInputs = [];
    for (const f of document.querySelectorAll('iframe')) {
      try {
        const d = f.contentDocument;
        if (d) iframeInputs.push(...d.querySelectorAll('.msg-form__contenteditable'));
      } catch { /* cross-origin */ }
    }
    console.warn(`[FusenLink] typeText: NO ELEMENT matched selector "${step.selector}" — nothing will be typed.`,
      'top-document matches:', document.querySelectorAll('.msg-form__contenteditable').length,
      'iframe matches:', iframeInputs.length,
      'iframes on page:', document.querySelectorAll('iframe').length);
    return;
  }

  console.log(`[FusenLink] typeText: target <${el.tagName?.toLowerCase()}> class="${(el.className || '').toString().slice(0, 80)}"`,
    'currentText:', JSON.stringify(readText(el).slice(0, 80)),
    'willType:', JSON.stringify(text.slice(0, 80)));

  el.focus();
  await DomOps.delay(100);

  if (el.contentEditable === 'true') {
    await waitForContentToSettle(el);
    console.log('[FusenLink] typeText: after settle, currentText:', JSON.stringify(readText(el).slice(0, 80)));

    // Two passes: if the editor re-restored its draft while we were typing, the
    // verify below catches it and we start over on a now-settled box.
    for (let attempt = 0; attempt < 2; attempt++) {
      const cleared = await clearContentEditable(el);
      console.log(`[FusenLink] typeText: clear attempt ${attempt + 1} success=${cleared}, text now:`, JSON.stringify(readText(el).slice(0, 80)));
      if (!cleared) {
        console.warn('[FusenLink] typeText: could not clear the editor; existing draft may persist');
      }
      el.focus();
      // Type character-by-character with human-like delays to avoid bot detection.
      // insertTextIntoContentEditable fires proper InputEvents that React picks up.
      for (const char of text) {
        insertTextIntoContentEditable(el, char);
        await DomOps.delay(20 + Math.random() * 30);
      }
      await DomOps.delay(200);
      const after = readText(el);
      console.log('[FusenLink] typeText: after typing, editor contains:', JSON.stringify(after.slice(0, 120)));
      if (after === text.trim()) return;
      console.warn('[FusenLink] typeText: editor content did not match after typing; retrying');
      await waitForContentToSettle(el, { timeoutMs: 1500 });
    }
  } else {
    const nativeSetter = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(el), 'value'
    )?.set || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (nativeSetter) {
      nativeSetter.call(el, text);
    } else {
      el.value = text;
    }
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
}
