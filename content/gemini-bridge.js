/**
 * Truth Bar — Gemini Web Discussion Bridge (Runs on https://gemini.google.com/*)
 *
 * When the user clicks "Discuss in Gemini" on a Truth Bar claim card, this script
 * checks if THIS specific tab was opened by Truth Bar with a pending prompt,
 * injects the prompt into Gemini's composer (without using innerHTML, safe under
 * Google's TrustedTypes CSP), and submits it automatically.
 */
(() => {
  if (window.__ytTruthGeminiBridgeLoaded) return;
  window.__ytTruthGeminiBridgeLoaded = true;

  const EDITOR_SELECTORS = [
    'rich-textarea .ql-editor[contenteditable="true"]',
    'div.ql-editor[contenteditable="true"]',
    'rich-textarea [contenteditable="true"]',
    'div[role="textbox"][contenteditable="true"]',
    'textarea[aria-label*="prompt" i]',
    'textarea'
  ];

  function findVisibleEditor() {
    for (const sel of EDITOR_SELECTORS) {
      const candidates = document.querySelectorAll(sel);
      for (const el of candidates) {
        const rect = el.getBoundingClientRect();
        if (rect.width > 40 && rect.height > 10) {
          return el;
        }
      }
    }
    return null;
  }

  function findEnabledSendButton() {
    const candidates = [
      ...document.querySelectorAll('button.send-button'),
      ...document.querySelectorAll('.send-button-container button'),
      ...Array.from(
        document.querySelectorAll('mat-icon[data-mat-icon-name="send"], mat-icon[fonticon="send"]')
      )
        .map((icon) => icon.closest('button'))
        .filter(Boolean),
      ...document.querySelectorAll('button[aria-label*="Send" i]'),
      ...document.querySelectorAll('button[mattooltip*="Send" i]')
    ];

    for (const btn of candidates) {
      if (!btn) continue;
      if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') continue;
      const label = (
        btn.getAttribute('aria-label') ||
        btn.getAttribute('mattooltip') ||
        ''
      ).toLowerCase();
      if (label.includes('stop') || label.includes('mic') || label.includes('upload')) continue;
      const rect = btn.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        return btn;
      }
    }
    return null;
  }

  function insertPromptIntoEditor(editor, promptText) {
    editor.focus();

    if (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') {
      const proto =
        editor.tagName === 'TEXTAREA'
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) {
        setter.call(editor, promptText);
      } else {
        editor.value = promptText;
      }
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      editor.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }

    // Contenteditable / Quill rich-textarea
    try {
      editor.textContent = '';
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      const sel = window.getSelection();
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(range);
      }
      document.execCommand('insertText', false, promptText);
    } catch {
      // Fall through to safe DOM node insertion below
    }

    // Verify insertion worked; if not, build <p> nodes without innerHTML (TrustedTypes-safe)
    const currentLen = (editor.textContent || '').trim().length;
    if (currentLen < Math.min(15, promptText.trim().length)) {
      editor.textContent = '';
      const lines = promptText.split('\n');
      for (const line of lines) {
        const p = document.createElement('p');
        p.textContent = line.length > 0 ? line : '\u00A0';
        editor.appendChild(p);
      }
      editor.classList.remove('ql-blank');
    }

    editor.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        cancelable: true,
        inputType: 'insertText',
        data: promptText
      })
    );
    editor.dispatchEvent(new Event('change', { bubbles: true }));
    return (editor.textContent || '').trim().length > 0;
  }

  async function waitForEditor(timeoutMs = 20000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const ed = findVisibleEditor();
      if (ed) return ed;
      await new Promise((r) => setTimeout(r, 250));
    }
    return null;
  }

  async function submitPrompt(editor) {
    // Wait up to 3s for Angular to process input and enable the Send button
    const start = Date.now();
    while (Date.now() - start < 3000) {
      const sendBtn = findEnabledSendButton();
      if (sendBtn) {
        sendBtn.click();
        return true;
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    // Language-independent fallback: press Enter in the editor
    editor.focus();
    editor.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        keyCode: 13,
        which: 13,
        bubbles: true,
        cancelable: true
      })
    );
    return false;
  }

  async function run() {
    let resp;
    try {
      resp = await chrome.runtime.sendMessage({ type: 'PEEK_GEMINI_PROMPT' });
    } catch {
      return;
    }
    if (!resp?.ok || !resp.prompt) return;

    const promptText = resp.prompt;
    const editor = await waitForEditor(20000);
    if (!editor) return;

    // Give Angular one brief beat after mount before inserting
    await new Promise((r) => setTimeout(r, 350));

    // Clear the pending prompt only once we actually have the editor ready
    try {
      await chrome.runtime.sendMessage({ type: 'CLEAR_GEMINI_PROMPT' });
    } catch {
      // ignore
    }

    const inserted = insertPromptIntoEditor(editor, promptText);
    if (inserted) {
      await new Promise((r) => setTimeout(r, 250));
      await submitPrompt(editor);
    }
  }

  run();
})();
