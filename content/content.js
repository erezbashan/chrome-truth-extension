/**
 * YouTube Truth Bar — Content Script (Runs in ISOLATED world)
 *
 * Manages:
 *  - Injecting the Top Bar, Timeline Markers, and Expandable Drawer above the YouTube player
 *  - Requesting Closed Captions (CC) from page-bridge.js
 *  - Playback-first chunk scheduling in parallel with video playback
 *  - Real-time 60fps synchronization of the live bar with video currentTime + 10s linger buffer
 */
(() => {
  if (window.__ytTruthContentInitialized) return;
  window.__ytTruthContentInitialized = true;
  console.info('[Truth Bar] Content script initialized (v1.0.26)');

  const STATE = {
    videoId: null,
    metadata: null,
    languageCode: 'en',
    hasCaptions: false,
    segments: [],
    chunks: [], // Array of { index, startTime, endTime, segments }
    analyzedChunks: {}, // chunkIndex -> chunkResult
    isVideoRelevant: true,
    irrelevantReason: '',
    isAnalyzing: false,
    isPaused: false,
    error: null,
    missingApiKey: false,
    showKeyPanel: false,
    showFeedbackPanel: false,
    drawerOpen: false,
    drawerMode: 'SINGLE', // 'SINGLE' | 'ALL'
    focusedClaimId: null,
    activeFilter: 'ALL', // 'ALL' | 'FALSE' | 'QUESTIONABLE' | 'TRUE'
    activeClaimId: null,
    settings: {
      version: '1.0.26',
      hasApiKey: false,
      maskedKey: '',
      geminiModel: 'gemini-3.8-flash',
      enableSearchGrounding: true,
      autoCheck: true,
      chunkDurationSec: 300,
      lookaheadBufferSec: 45,
      lingerDurationSec: 10
    }
  };

  let rootEl = null;
  let videoEl = null;
  let currentRunToken = 0;
  let pendingRequests = new Map();
  let reqCounter = 0;
  let rafPending = false;
  let ttPolicy = null;
  const lastHtmlByEl = new WeakMap();
  const actionStatusTimers = new WeakMap();
  let lastStatusAnnouncement = '';
  let lastDrawerViewKey = '';
  let isPointerSelectingDrawer = false;

  /**
   * Safe HTML setter compatible with YouTube's TrustedTypes CSP.
   * Memoizes the last rendered HTML per element so frequent timeupdate ticks
   * never wipe active text selection or scroll position when content hasn't changed.
   */
  function setSafeHtml(el, html) {
    if (!el) return;
    if (lastHtmlByEl.get(el) === html) return;
    lastHtmlByEl.set(el, html);
    try {
      if (window.trustedTypes && window.trustedTypes.createPolicy) {
        if (!ttPolicy) {
          ttPolicy = window.trustedTypes.createPolicy('ytTruthBarPolicy', {
            createHTML: (s) => s
          });
        }
        el.innerHTML = ttPolicy.createHTML(html);
        return;
      }
    } catch {
      // Fallback below if policy creation is restricted
    }
    el.innerHTML = html;
  }

  /**
   * Only assign textContent when changed so Chrome never collapses an active text selection.
   */
  function setTextIfChanged(el, text) {
    if (!el) return;
    const next = String(text ?? '');
    if (el.textContent !== next) {
      el.textContent = next;
    }
  }

  function hasActiveSelectionInside(el) {
    if (!el) return false;
    try {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.toString()) return false;
      return (
        (sel.anchorNode && el.contains(sel.anchorNode)) ||
        (sel.focusNode && el.contains(sel.focusNode))
      );
    } catch {
      return false;
    }
  }

  function getShortBarLabel(claim) {
    if (!claim) return '';
    const raw = String(claim.shortLabel || claim.claimText || '')
      .replace(/^["'“”]+|["'“”]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    const maxLen = 52;
    if (raw.length <= maxLen) return raw;
    const cut = raw.slice(0, maxLen);
    const lastSpace = cut.lastIndexOf(' ');
    const trimmed = (lastSpace > 24 ? cut.slice(0, lastSpace) : cut).replace(/[,;:\-–—]+$/, '');
    return `${trimmed}…`;
  }

  function getCleanVideoTitle() {
    return (
      STATE.metadata?.title ||
      document.title.replace(/ - YouTube$/, '').replace(/\s*[|-]\s*(Coursera|edX).*$/i, '') ||
      'Video'
    ).trim();
  }

  function getVideoTimestampUrl(seconds) {
    const sec = Math.max(0, Math.floor(seconds || 0));
    const isYtId =
      STATE.videoId &&
      !STATE.videoId.startsWith('coursera_') &&
      !STATE.videoId.startsWith('edx_');
    if (isYtId) {
      return isShortsPage()
        ? `https://www.youtube.com/shorts/${STATE.videoId}`
        : `https://www.youtube.com/watch?v=${STATE.videoId}&t=${sec}s`;
    }
    return window.location.href;
  }

  function buildClaimShareData(claim) {
    const videoTitle = getCleanVideoTitle();
    const videoUrl = getVideoTimestampUrl(claim.startTime);
    const timeLabel = formatTime(claim.startTime);
    const verdictEmoji =
      claim.verdict === 'TRUE' ? '✅' : claim.verdict === 'FALSE' ? '❌' : '⚠️';

    const lines = [
      `${verdictEmoji} ${claim.verdict} (${timeLabel}) — "${claim.claimText}"`,
      `Fact check: ${claim.explanation}`
    ];
    if (Array.isArray(claim.sources) && claim.sources.length > 0 && claim.sources[0]?.url) {
      lines.push(`Source: ${claim.sources[0].url}`);
    }
    const textWithoutUrl = lines.join('\n');
    const fullText = `${textWithoutUrl}\nVideo: ${videoTitle} — ${videoUrl}`;

    return {
      title: `${verdictEmoji} ${claim.verdict}: ${videoTitle}`,
      videoTitle,
      videoUrl,
      textWithoutUrl,
      fullText
    };
  }

  function buildGeminiDiscussionPrompt(claim) {
    const videoTitle = getCleanVideoTitle();
    const videoUrl = getVideoTimestampUrl(claim.startTime);
    const timeLabel = formatTime(claim.startTime);
    const lines = [
      `I'm watching "${videoTitle}" (${videoUrl}) and at ${timeLabel} the speaker claims:`,
      `"${claim.claimText}"`,
      '',
      `A fact-check marked this as ${claim.verdict}: "${claim.explanation}"`,
      '',
      'Can you explain the full context, evidence, and any nuances around this claim so we can discuss it?'
    ];
    return lines.join('\n');
  }

  function legacyCopy(text) {
    const previousFocus = document.activeElement;
    const field = Object.assign(document.createElement('textarea'), { value: text });
    field.setAttribute('readonly', '');
    field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0;pointer-events:none;';
    document.body.append(field);
    field.select();
    try {
      return document.execCommand('copy');
    } catch {
      return false;
    } finally {
      field.remove();
      if (previousFocus && typeof previousFocus.focus === 'function') {
        previousFocus.focus({ preventScroll: true });
      }
    }
  }

  async function copyTextToClipboard(text) {
    if (!text) return false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fall through to synchronous fallback when clipboard API is blocked (e.g. iframe policy)
    }
    return legacyCopy(text);
  }

  function reportActionStatus(button, ok, successMsg = 'Copied', failMsg = 'Copy failed', durationMs = 2200) {
    if (!button) return;
    const tip = button.nextElementSibling;
    clearTimeout(actionStatusTimers.get(button));
    button.removeAttribute('data-copied');
    button.removeAttribute('data-failed');

    let message = ok ? successMsg : failMsg;
    if (message === lastStatusAnnouncement) {
      message += '\u00A0';
    }
    lastStatusAnnouncement = message;

    if (tip) tip.textContent = '';
    void button.offsetWidth;
    button.setAttribute(ok ? 'data-copied' : 'data-failed', '');
    requestAnimationFrame(() => {
      if (tip) tip.textContent = message;
    });

    actionStatusTimers.set(
      button,
      setTimeout(() => {
        button.removeAttribute('data-copied');
        button.removeAttribute('data-failed');
        if (tip) tip.textContent = '';
      }, durationMs)
    );
  }

  // Listen for responses from page-bridge.js (MAIN world)
  window.addEventListener('YT_TRUTH_VIDEO_DATA_RESULT', (event) => {
    const detail = event.detail || {};
    const resolver = pendingRequests.get(detail.requestId);
    if (resolver) {
      pendingRequests.delete(detail.requestId);
      resolver(detail);
    }
  });

  // Listen for progressive Step 1 & Step 2 updates from background service worker
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.type === 'CHUNK_UPDATED' && message.videoId === STATE.videoId) {
      if (message.chunkResult) {
        STATE.analyzedChunks[message.chunkIndex] = message.chunkResult;
      }
      if (message.videoCache) {
        STATE.isVideoRelevant = message.videoCache.isVideoRelevant !== false;
        STATE.irrelevantReason = message.videoCache.irrelevantReason || '';
      }
      scheduleRender();
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'SETTINGS_UPDATED') {
      refreshSettingsAndMaybeRestart();
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });

  function fetchVideoDataFromBridge(videoId) {
    return new Promise((resolve) => {
      const requestId = `req_${++reqCounter}_${Date.now()}`;
      const timeout = setTimeout(() => {
        if (pendingRequests.has(requestId)) {
          pendingRequests.delete(requestId);
          resolve({ success: false, error: 'Timed out reading YouTube player data' });
        }
      }, 12000);

      pendingRequests.set(requestId, (result) => {
        clearTimeout(timeout);
        resolve(result);
      });

      window.dispatchEvent(
        new CustomEvent('YT_TRUTH_FETCH_VIDEO_DATA', {
          detail: { requestId, videoId }
        })
      );
    });
  }

  function seekToSeconds(seconds) {
    window.dispatchEvent(
      new CustomEvent('YT_TRUTH_SEEK_TO', {
        detail: { seconds }
      })
    );
  }

  function getAdapter() {
    return window.__ytTruthPlatformAdapter;
  }

  function isShortsPage() {
    const adapter = getAdapter();
    if (adapter) return adapter.isShortsPage();
    try {
      return window.location.pathname.startsWith('/shorts/');
    } catch {
      return false;
    }
  }

  function getWatchVideoId() {
    const adapter = getAdapter();
    if (adapter) return adapter.getWatchVideoId();
    try {
      const url = new URL(window.location.href);
      if (url.pathname === '/watch') {
        return url.searchParams.get('v');
      }
      if (url.pathname.startsWith('/shorts/')) {
        const match = url.pathname.match(/^\/shorts\/([a-zA-Z0-9_-]{8,15})/);
        return match ? match[1] : null;
      }
      return null;
    } catch {
      return null;
    }
  }

  function getCurrentTimeSec() {
    const adapter = getAdapter();
    if (adapter) return adapter.getCurrentPlaybackTime(videoEl);
    return videoEl ? videoEl.currentTime || 0 : 0;
  }

  function formatTime(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    if (hrs > 0) {
      return `${hrs}:${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
    }
    return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }

  /**
   * Ensure #yt-truth-root is mounted directly above the active video player
   * across YouTube (Default, Theater, Fullscreen, Shorts), Coursera, and edX.
   */
  function ensureRootMounted() {
    if (!getWatchVideoId()) {
      if (rootEl && rootEl.parentNode) {
        rootEl.parentNode.removeChild(rootEl);
      }
      return null;
    }

    if (!rootEl) {
      rootEl = createRootDom();
    }

    const adapter = getAdapter();
    if (adapter) {
      return adapter.mountRootAbovePlayer(rootEl);
    }
    return null;
  }

  function createRootDom() {
    const container = document.createElement('div');
    container.id = 'yt-truth-root';

    setSafeHtml(container, `
      <div class="yt-truth-bar state-idle" id="yt-truth-bar">
        <div class="yt-truth-bar-main">
          <div class="yt-truth-grade-section" id="yt-truth-grade-section">
            <span class="yt-truth-brand-dot"></span>
            <span class="yt-truth-relevance-pill" id="yt-truth-relevance-pill" title="Percentage of video containing verifiable factual claims">
              Analyzing...
            </span>
            <span class="yt-truth-score-pill" id="yt-truth-score-pill" title="Overall accuracy score across verified claims">
              <span class="yt-truth-score-value" id="yt-truth-score-value">—</span>
              <span class="yt-truth-counters" id="yt-truth-counters"></span>
            </span>
          </div>

          <div class="yt-truth-live-section" id="yt-truth-live-section" dir="auto">
            <span class="yt-truth-verdict-badge" id="yt-truth-verdict-badge" style="display:none;"></span>
            <span class="yt-truth-live-time" id="yt-truth-live-time" style="display:none;"></span>
            <div class="yt-truth-live-text-wrap">
              <div class="yt-truth-live-claim" id="yt-truth-live-claim">Initializing YouTube Truth Bar...</div>
              <div class="yt-truth-live-explanation" id="yt-truth-live-explanation"></div>
            </div>
            <span class="yt-truth-searching-pill" id="yt-truth-searching-pill" style="display:none;">
              🔍 Web Verifying...
            </span>
          </div>

          <div class="yt-truth-right-section">
            <span class="yt-truth-version-badge" id="yt-truth-version-badge" title="Extension Build Version">v1.0.26</span>
            <span class="yt-truth-progress-badge" id="yt-truth-progress-badge">
              <span class="yt-truth-spinner" id="yt-truth-spinner"></span>
              <span id="yt-truth-progress-text">Starting</span>
            </span>
            <button type="button" class="yt-truth-expand-btn" id="yt-truth-expand-btn">
              ▼ Claims
            </button>
          </div>
        </div>

        <div class="yt-truth-timeline" id="yt-truth-timeline">
          <div id="yt-truth-timeline-chunks"></div>
          <div id="yt-truth-timeline-ticks"></div>
          <div class="yt-truth-timeline-playhead" id="yt-truth-timeline-playhead" style="left: 0%;"></div>
        </div>
      </div>

      <div class="yt-truth-drawer hidden" id="yt-truth-drawer">
        <div class="yt-truth-key-box hidden" id="yt-truth-key-box">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <span style="font-size: 12.5px; color: #bfdbfe; font-weight: 700;">
              🔑 Gemini API Key Setup
            </span>
            <span id="yt-truth-key-status-label" style="font-size: 11px; color: #93c5fd;"></span>
          </div>
          <div class="yt-truth-key-steps">
            1. Open <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener noreferrer">Google AI Studio (aistudio.google.com/apikey) ↗</a> and click <strong>"Create API key"</strong> (free).<br/>
            2. Paste your key below (starts with <code>AIzaSy...</code>) and click <strong>Save & Check Video</strong>. Your key is stored locally in your browser.
          </div>
          <div class="yt-truth-key-row">
            <input type="password" class="yt-truth-key-input" id="yt-truth-key-input" placeholder="Paste Gemini API key (AIzaSy...)" />
            <button type="button" class="yt-truth-fb-primary-btn" id="yt-truth-save-key-btn">Save & Check Video</button>
            <button type="button" class="yt-truth-action-btn" id="yt-truth-close-key-btn">Hide</button>
          </div>
        </div>

        <div class="yt-truth-feedback-box hidden" id="yt-truth-feedback-box">
          <div class="yt-truth-fb-row">
            <span style="font-size: 12.5px; color: #f8fafc; font-weight: 700;">
              ✉ Send Tool Feedback to Erez (erez.bashan@gmail.com)
            </span>
            <select class="yt-truth-fb-select" id="yt-truth-fb-category">
              <option value="General Feedback">General Feedback / Idea</option>
              <option value="Bug / Issue">Bug / Technical Issue</option>
            </select>
          </div>
          <textarea
            class="yt-truth-fb-textarea"
            id="yt-truth-fb-message"
            placeholder="Share your feedback, feature ideas, or report a bug with the extension..."
          ></textarea>
          <div class="yt-truth-fb-row">
            <label style="font-size: 11.5px; color: #cbd5e1; display:flex; align-items:center; gap:6px; cursor:pointer;">
              <input type="checkbox" id="yt-truth-fb-include-ctx" checked />
              Include current video URL, timestamp &amp; version
            </label>
            <div style="display:flex; align-items:center; gap:8px;">
              <button type="button" class="yt-truth-fb-primary-btn" id="yt-truth-fb-gmail-btn" title="Open pre-filled email in Gmail web">
                Send via Gmail ↗
              </button>
              <button type="button" class="yt-truth-action-btn" id="yt-truth-fb-mailto-btn" title="Open in default desktop email client">
                Email App (mailto)
              </button>
              <button type="button" class="yt-truth-action-btn" id="yt-truth-fb-cancel-btn">Cancel</button>
            </div>
          </div>
        </div>

        <div class="yt-truth-drawer-header" id="yt-truth-drawer-header">
          <div class="yt-truth-drawer-summary" id="yt-truth-drawer-summary" dir="auto">
            Waiting for transcript analysis...
          </div>
          <div class="yt-truth-drawer-controls">
            <div class="yt-truth-filter-group" id="yt-truth-filter-group">
              <button type="button" class="yt-truth-filter-btn active" data-filter="ALL">All</button>
              <button type="button" class="yt-truth-filter-btn" data-filter="FALSE">✗ False</button>
              <button type="button" class="yt-truth-filter-btn" data-filter="QUESTIONABLE">⚠ Questionable</button>
              <button type="button" class="yt-truth-filter-btn" data-filter="TRUE">✓ True</button>
            </div>
            <button type="button" class="yt-truth-action-btn" id="yt-truth-pause-btn">⏸ Pause</button>
            <button type="button" class="yt-truth-action-btn" id="yt-truth-recheck-btn">↻ Re-check</button>
            <button type="button" class="yt-truth-action-btn" id="yt-truth-key-toggle-btn" title="Set or change your Gemini API key">🔑 Key</button>
            <button type="button" class="yt-truth-action-btn" id="yt-truth-feedback-toggle-btn" title="Send feedback or report an issue">✉ Feedback</button>
            <button type="button" class="yt-truth-close-drawer-btn" id="yt-truth-close-drawer-btn">✕ Close</button>
          </div>
        </div>

        <div class="yt-truth-claims-list" id="yt-truth-claims-list" dir="auto"></div>
      </div>
    `);

    // Toggle drawer when clicking the bar (unless user just dragged to select text)
    const barEl = container.querySelector('#yt-truth-bar');
    barEl.addEventListener('click', (e) => {
      if (e.target.closest('.yt-truth-timeline-tick')) return;
      if (hasActiveSelectionInside(barEl)) return;

      // Clicking specifically on the "▼ Claims (N)" button on the right opens/toggles ALL claims
      if (e.target.closest('#yt-truth-expand-btn')) {
        if (STATE.drawerOpen && STATE.drawerMode === 'ALL') {
          STATE.drawerOpen = false;
        } else {
          STATE.drawerOpen = true;
          STATE.drawerMode = 'ALL';
        }
        scheduleRender();
        return;
      }

      // Clicking on the bar itself (e.g. on the active claim being evaluated):
      // Show ONLY the current claim in SINGLE mode (with a "More / Show all claims" button)
      const currentTime = getCurrentTimeSec();
      const activeClaim = findActiveClaimAtTime(currentTime);

      if (STATE.drawerOpen) {
        STATE.drawerOpen = false;
      } else if (activeClaim) {
        STATE.drawerOpen = true;
        STATE.drawerMode = 'SINGLE';
        STATE.focusedClaimId = activeClaim.id;
      } else {
        STATE.drawerOpen = true;
        STATE.drawerMode = 'ALL';
      }
      scheduleRender();
    });

    // Track pointer drag selection inside drawer so background chunk updates never interrupt drag-copy
    const drawerNode = container.querySelector('#yt-truth-drawer');
    drawerNode?.addEventListener('pointerdown', () => {
      isPointerSelectingDrawer = true;
    });
    window.addEventListener('pointerup', () => {
      if (isPointerSelectingDrawer) {
        isPointerSelectingDrawer = false;
      }
    });
    window.addEventListener('pointercancel', () => {
      isPointerSelectingDrawer = false;
    });

    // Prevent clicks/drags inside Truth Bar or Drawer from bubbling to YouTube's fullscreen #movie_player
    container.addEventListener('mousedown', (e) => {
      e.stopPropagation();
    });
    container.addEventListener('dblclick', (e) => {
      e.stopPropagation();
    });

    // Filter buttons inside drawer
    const filterGroup = container.querySelector('#yt-truth-filter-group');
    filterGroup.addEventListener('click', (e) => {
      const btn = e.target.closest('.yt-truth-filter-btn');
      if (!btn) return;
      e.stopPropagation();
      STATE.activeFilter = btn.getAttribute('data-filter') || 'ALL';
      scheduleRender();
    });

    // Pause / Resume button
    const pauseBtn = container.querySelector('#yt-truth-pause-btn');
    pauseBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      STATE.isPaused = !STATE.isPaused;
      if (!STATE.isPaused) {
        maybeAnalyzeCurrentWindow(currentRunToken);
      }
      scheduleRender();
    });

    // Re-check video button
    const recheckBtn = container.querySelector('#yt-truth-recheck-btn');
    recheckBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!STATE.videoId) return;
      await chrome.runtime.sendMessage({
        type: 'CLEAR_VIDEO_CACHE',
        videoId: STATE.videoId
      });
      STATE.analyzedChunks = {};
      STATE.isVideoRelevant = true;
      STATE.irrelevantReason = '';
      STATE.isPaused = false;
      STATE.error = null;
      scheduleRender();
      maybeAnalyzeCurrentWindow(++currentRunToken);
    });

    // Save API key button inside drawer
    const saveKeyBtn = container.querySelector('#yt-truth-save-key-btn');
    saveKeyBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const input = container.querySelector('#yt-truth-key-input');
      const val = (input?.value || '').trim();
      if (!val) return;
      await chrome.runtime.sendMessage({
        type: 'SAVE_SETTINGS',
        settings: { customApiKey: val }
      });
      input.value = '';
      STATE.missingApiKey = false;
      STATE.showKeyPanel = false;
      STATE.error = null;
      await refreshSettingsAndMaybeRestart();
    });

    // Key panel toggle & close buttons
    container.querySelector('#yt-truth-key-toggle-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      STATE.showKeyPanel = !STATE.showKeyPanel;
      scheduleRender();
    });
    container.querySelector('#yt-truth-close-key-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      STATE.showKeyPanel = false;
      scheduleRender();
    });

    // Feedback panel toggle & cancel buttons
    container.querySelector('#yt-truth-feedback-toggle-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      STATE.showFeedbackPanel = !STATE.showFeedbackPanel;
      scheduleRender();
    });
    container.querySelector('#yt-truth-fb-cancel-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      STATE.showFeedbackPanel = false;
      scheduleRender();
    });

    function buildFeedbackEmailPayload() {
      const category =
        container.querySelector('#yt-truth-fb-category')?.value || 'General Feedback';
      const userMsg = (
        container.querySelector('#yt-truth-fb-message')?.value || ''
      ).trim();
      const includeCtx = Boolean(
        container.querySelector('#yt-truth-fb-include-ctx')?.checked
      );
      const version = STATE.settings?.version || '1.0.26';
      const videoTitle = getCleanVideoTitle();
      const currentTimeSec = Math.floor(getCurrentTimeSec());
      const videoUrl = getVideoTimestampUrl(currentTimeSec);

      const subject = `[Truth Bar v${version}] ${category}: ${videoTitle.slice(0, 55)}`;
      const bodyLines = [
        userMsg || '(Write your feedback here)',
        ''
      ];
      if (includeCtx) {
        bodyLines.push(
          '---',
          `Video: ${videoTitle}`,
          `Link at timestamp (${formatTime(currentTimeSec)}): ${videoUrl}`,
          `Extension Version: v${version}`
        );
      }
      return {
        to: 'erez.bashan@gmail.com',
        subject,
        body: bodyLines.join('\n')
      };
    }

    container.querySelector('#yt-truth-fb-gmail-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const { to, subject, body } = buildFeedbackEmailPayload();
      const gmailUrl = `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(
        to
      )}&su=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
      window.open(gmailUrl, '_blank', 'noopener,noreferrer');
      STATE.showFeedbackPanel = false;
      scheduleRender();
    });

    container.querySelector('#yt-truth-fb-mailto-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const { to, subject, body } = buildFeedbackEmailPayload();
      const mailtoUrl = `mailto:${to}?subject=${encodeURIComponent(
        subject
      )}&body=${encodeURIComponent(body)}`;
      window.open(mailtoUrl, '_blank');
      STATE.showFeedbackPanel = false;
      scheduleRender();
    });

    // Delegate click on timeline ticks, claim card actions (seek, copy, share, Gemini), and footer controls
    container.addEventListener('click', async (e) => {
      e.stopPropagation();

      const tick = e.target.closest('.yt-truth-timeline-tick');
      if (tick) {
        const sec = parseFloat(tick.getAttribute('data-start') || '0');
        const claimId = tick.getAttribute('data-claim-id');
        seekToSeconds(sec);
        if (claimId) {
          STATE.drawerOpen = true;
          STATE.drawerMode = 'SINGLE';
          STATE.focusedClaimId = claimId;
          scheduleRender();
        }
        return;
      }

      const showAllBtn = e.target.closest('#yt-truth-show-all-btn');
      if (showAllBtn) {
        STATE.drawerMode = 'ALL';
        scheduleRender();
        return;
      }

      const closeSingleBtn = e.target.closest('#yt-truth-close-single-btn, #yt-truth-close-drawer-btn');
      if (closeSingleBtn) {
        STATE.drawerOpen = false;
        scheduleRender();
        return;
      }

      const seekBtn = e.target.closest('.yt-truth-seek-btn');
      if (seekBtn) {
        const sec = parseFloat(seekBtn.getAttribute('data-start') || '0');
        seekToSeconds(sec);
        return;
      }

      const copyBtn = e.target.closest('.yt-truth-copy-claim-btn');
      if (copyBtn) {
        const claimId = copyBtn.getAttribute('data-claim-id');
        const claim = getAllClaims().find((c) => c.id === claimId);
        if (!claim) return;
        const { fullText } = buildClaimShareData(claim);
        const ok = await copyTextToClipboard(fullText);
        reportActionStatus(copyBtn, ok, '✓ Copied', 'Copy failed');
        return;
      }

      const shareBtn = e.target.closest('.yt-truth-share-claim-btn');
      if (shareBtn) {
        const claimId = shareBtn.getAttribute('data-claim-id');
        const claim = getAllClaims().find((c) => c.id === claimId);
        if (!claim) return;
        const shareData = buildClaimShareData(claim);
        if (typeof navigator.share === 'function') {
          try {
            await navigator.share({
              title: shareData.title,
              text: shareData.textWithoutUrl,
              url: shareData.videoUrl
            });
            reportActionStatus(shareBtn, true, '✓ Shared', 'Share failed');
            return;
          } catch (err) {
            if (err && err.name === 'AbortError') return;
            // Fallback to copying share snippet below
          }
        }
        const ok = await copyTextToClipboard(shareData.fullText);
        reportActionStatus(shareBtn, ok, '✓ Share text copied', 'Share failed');
        return;
      }

      const geminiBtn = e.target.closest('.yt-truth-gemini-claim-btn');
      if (geminiBtn) {
        const claimId = geminiBtn.getAttribute('data-claim-id');
        const claim = getAllClaims().find((c) => c.id === claimId);
        if (!claim) return;
        const prompt = buildGeminiDiscussionPrompt(claim);
        // Copy to clipboard as a backup, then open Gemini tab with auto-injection via background worker
        await copyTextToClipboard(prompt);
        let openedViaSw = false;
        try {
          const resp = await chrome.runtime.sendMessage({
            type: 'OPEN_GEMINI_DISCUSSION',
            prompt
          });
          openedViaSw = Boolean(resp?.ok);
        } catch {
          openedViaSw = false;
        }
        if (!openedViaSw) {
          window.open('https://gemini.google.com/app', '_blank', 'noopener,noreferrer');
        }
        reportActionStatus(
          geminiBtn,
          true,
          openedViaSw ? '✓ Opening Gemini with prompt...' : '✓ Prompt copied — paste in Gemini',
          'Opening Gemini...',
          3000
        );
      }
    });

    return container;
  }

  /**
   * Group transcript segments into ~3.5-minute chunks so Gemini checks EVERY claim
   */
  function buildTranscriptChunks(segments, chunkDurationSec) {
    if (!Array.isArray(segments) || segments.length === 0) return [];
    const chunks = [];
    let currentSegments = [];
    let chunkStart = segments[0].start;
    let chunkIndex = 0;

    for (const seg of segments) {
      if (currentSegments.length > 0 && seg.start - chunkStart >= chunkDurationSec) {
        const lastSeg = currentSegments[currentSegments.length - 1];
        chunks.push({
          index: chunkIndex++,
          startTime: chunkStart,
          endTime: lastSeg.end,
          segments: currentSegments
        });
        currentSegments = [seg];
        chunkStart = seg.start;
      } else {
        currentSegments.push(seg);
      }
    }

    if (currentSegments.length > 0) {
      const lastSeg = currentSegments[currentSegments.length - 1];
      chunks.push({
        index: chunkIndex,
        startTime: chunkStart,
        endTime: lastSeg.end,
        segments: currentSegments
      });
    }

    return chunks;
  }

  /**
   * Flatten all claims across analyzed chunks, sorted by startTime
   */
  function getAllClaims() {
    const all = [];
    for (const ch of Object.values(STATE.analyzedChunks)) {
      if (ch && Array.isArray(ch.claims)) {
        for (const claim of ch.claims) {
          all.push(claim);
        }
      }
    }
    return all.sort((a, b) => a.startTime - b.startTime);
  }

  /**
   * Compute General Video Grade metrics:
   *  - relevancePct: average factual content % across checked chunks
   *  - accuracyPct: weighted truth score across all verified claims
   *  - counts of TRUE, QUESTIONABLE, FALSE
   */
  function computeMetrics() {
    const chunkValues = Object.values(STATE.analyzedChunks);
    const checkedCount = chunkValues.length;
    const totalChunks = STATE.chunks.length;

    if (!STATE.isVideoRelevant) {
      return {
        isRelevant: false,
        relevancePct: 0,
        accuracyPct: null,
        trueCount: 0,
        questionableCount: 0,
        falseCount: 0,
        totalClaims: 0,
        checkedCount,
        totalChunks
      };
    }

    let sumFactualPct = 0;
    for (const ch of chunkValues) {
      sumFactualPct += typeof ch.chunkFactualPercentage === 'number' ? ch.chunkFactualPercentage : 0;
    }
    const relevancePct =
      checkedCount > 0 ? Math.round(sumFactualPct / checkedCount) : null;

    const claims = getAllClaims();
    let trueCount = 0;
    let questionableCount = 0;
    let falseCount = 0;

    for (const c of claims) {
      if (c.verdict === 'TRUE') trueCount++;
      else if (c.verdict === 'QUESTIONABLE') questionableCount++;
      else if (c.verdict === 'FALSE') falseCount++;
    }

    const totalClaims = claims.length;
    let accuracyPct = null;
    if (totalClaims > 0) {
      const weightedPoints = trueCount * 1.0 + questionableCount * 0.4;
      accuracyPct = Math.round((weightedPoints / totalClaims) * 100);
    }

    return {
      isRelevant: true,
      relevancePct,
      accuracyPct,
      trueCount,
      questionableCount,
      falseCount,
      totalClaims,
      checkedCount,
      totalChunks
    };
  }

  /**
   * Determine which claim (if any) should be shown on the live bar right now
   * using [claim.startTime - 0.3, claim.endTime + lingerDurationSec]
   */
  function findActiveClaimAtTime(currentTime) {
    const linger = STATE.settings.lingerDurationSec || 10;
    const claims = getAllClaims();
    const candidates = claims.filter(
      (c) => currentTime >= c.startTime - 0.3 && currentTime <= c.endTime + linger
    );
    if (candidates.length === 0) return null;

    // Prefer claims currently being spoken right now, otherwise highest severity / latest start
    const severityRank = { FALSE: 3, QUESTIONABLE: 2, TRUE: 1 };
    candidates.sort((a, b) => {
      const aSpeaking = currentTime <= a.endTime + 1.5 ? 1 : 0;
      const bSpeaking = currentTime <= b.endTime + 1.5 ? 1 : 0;
      if (aSpeaking !== bSpeaking) return bSpeaking - aSpeaking;
      const sevDiff = (severityRank[b.verdict] || 0) - (severityRank[a.verdict] || 0);
      if (sevDiff !== 0) return sevDiff;
      return b.startTime - a.startTime;
    });

    return candidates[0];
  }

  function scheduleRender() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      renderUI();
    });
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderUI() {
    const mounted = ensureRootMounted();
    if (!mounted) return;

    const barEl = mounted.querySelector('#yt-truth-bar');
    const relevancePill = mounted.querySelector('#yt-truth-relevance-pill');
    const scorePill = mounted.querySelector('#yt-truth-score-pill');
    const scoreValEl = mounted.querySelector('#yt-truth-score-value');
    const countersEl = mounted.querySelector('#yt-truth-counters');
    const verdictBadge = mounted.querySelector('#yt-truth-verdict-badge');
    const liveTimeEl = mounted.querySelector('#yt-truth-live-time');
    const liveTextWrap = mounted.querySelector('.yt-truth-live-text-wrap');
    const liveClaimEl = mounted.querySelector('#yt-truth-live-claim');
    const liveExpEl = mounted.querySelector('#yt-truth-live-explanation');
    const searchingPill = mounted.querySelector('#yt-truth-searching-pill');
    const progressBadge = mounted.querySelector('#yt-truth-progress-badge');
    const spinnerEl = mounted.querySelector('#yt-truth-spinner');
    const progressTextEl = mounted.querySelector('#yt-truth-progress-text');
    const expandBtn = mounted.querySelector('#yt-truth-expand-btn');
    const versionBadge = mounted.querySelector('#yt-truth-version-badge');
    if (versionBadge && STATE.settings?.version) {
      versionBadge.textContent = `v${STATE.settings.version}`;
    }
    const drawerEl = mounted.querySelector('#yt-truth-drawer');
    const keyBoxEl = mounted.querySelector('#yt-truth-key-box');
    const keyStatusLabel = mounted.querySelector('#yt-truth-key-status-label');
    const feedbackBoxEl = mounted.querySelector('#yt-truth-feedback-box');
    const pauseBtn = mounted.querySelector('#yt-truth-pause-btn');

    const currentTime = getCurrentTimeSec();
    const lastSegEnd =
      STATE.segments && STATE.segments.length > 0
        ? STATE.segments[STATE.segments.length - 1].end
        : 0;
    const duration =
      (videoEl && videoEl.duration && Number.isFinite(videoEl.duration)
        ? videoEl.duration
        : STATE.metadata?.lengthSeconds) ||
      lastSegEnd ||
      0;

    // Update playhead on timeline
    const playheadEl = mounted.querySelector('#yt-truth-timeline-playhead');
    if (playheadEl && duration > 0) {
      const pct = Math.max(0, Math.min(100, (currentTime / duration) * 100));
      playheadEl.style.left = `${pct}%`;
    }

    const metrics = computeMetrics();
    const activeClaim = findActiveClaimAtTime(currentTime);
    STATE.activeClaimId = activeClaim ? activeClaim.id : null;

    if (keyStatusLabel) {
      keyStatusLabel.textContent = STATE.settings?.hasApiKey
        ? `✓ Active (${STATE.settings.maskedKey})`
        : '⚠ No API key configured';
    }

    if (feedbackBoxEl) {
      feedbackBoxEl.classList.toggle('hidden', !STATE.showFeedbackPanel);
    }

    if (liveTextWrap) liveTextWrap.style.display = '';

    // 1. Missing API key state
    if (STATE.missingApiKey) {
      barEl.className = 'yt-truth-bar state-calm-yellow';
      relevancePill.textContent = 'Setup Needed';
      scoreValEl.textContent = 'API Key';
      scoreValEl.className = 'yt-truth-score-value score-mid';
      setSafeHtml(countersEl, '');
      verdictBadge.style.display = 'none';
      liveTimeEl.style.display = 'none';
      liveClaimEl.textContent =
        'Welcome! Click here to paste your free Gemini API key (takes 30 seconds)';
      liveExpEl.textContent = '';
      searchingPill.style.display = 'none';
      spinnerEl.style.display = 'none';
      progressTextEl.textContent = 'Setup Key';
      keyBoxEl.classList.remove('hidden');
    } else {
      keyBoxEl.classList.toggle('hidden', !STATE.showKeyPanel);
    }

    // 2. No Captions available state
    if (!STATE.missingApiKey && !STATE.hasCaptions && !STATE.isAnalyzing && STATE.chunks.length === 0) {
      barEl.className = 'yt-truth-bar state-na';
      relevancePill.textContent = 'Fact Check: N/A';
      scoreValEl.textContent = 'No CC';
      scoreValEl.className = 'yt-truth-score-value';
      setSafeHtml(countersEl, '');
      verdictBadge.style.display = 'none';
      liveTimeEl.style.display = 'none';
      liveClaimEl.textContent =
        STATE.error || 'No Closed Captions (CC) found on this video — cannot extract claims.';
      liveExpEl.textContent = '';
      searchingPill.style.display = 'none';
      spinnerEl.style.display = 'none';
      progressTextEl.textContent = 'N/A';
    }

    // 3. Video is Non-Relevant (Music, Fiction, Entertainment, etc.)
    else if (!STATE.missingApiKey && !metrics.isRelevant) {
      barEl.className = 'yt-truth-bar state-na';
      relevancePill.textContent = '0% Checkable';
      scoreValEl.textContent = 'N/A';
      scoreValEl.className = 'yt-truth-score-value';
      setSafeHtml(countersEl, '');
      verdictBadge.style.display = 'none';
      liveTimeEl.style.display = 'none';
      liveClaimEl.textContent = STATE.irrelevantReason || 'Not applicable (Entertainment / Fiction)';
      liveExpEl.textContent = '';
      searchingPill.style.display = 'none';
      spinnerEl.style.display = 'none';
      progressTextEl.textContent = 'Skipped';
    }

    // 4. Normal Factual Video
    else if (!STATE.missingApiKey) {
      // Update Left General Grade section
      if (metrics.relevancePct !== null) {
        relevancePill.textContent = `${metrics.relevancePct}% Checkable`;
      } else {
        relevancePill.textContent = 'Scanning CC...';
      }

      if (metrics.accuracyPct !== null) {
        scoreValEl.textContent = `${metrics.accuracyPct}% True`;
        scoreValEl.className =
          'yt-truth-score-value ' +
          (metrics.accuracyPct >= 80
            ? 'score-high'
            : metrics.accuracyPct >= 55
            ? 'score-mid'
            : 'score-low');
        setSafeHtml(
          countersEl,
          `
          <span class="yt-truth-cnt-true" title="True claims">${metrics.trueCount}✓</span>
          <span class="yt-truth-cnt-warn" title="Questionable claims">${metrics.questionableCount}⚠</span>
          <span class="yt-truth-cnt-false" title="False claims">${metrics.falseCount}✗</span>
        `
        );
      } else if (metrics.checkedCount > 0) {
        scoreValEl.textContent = '100% Clear';
        scoreValEl.className = 'yt-truth-score-value score-high';
        setSafeHtml(countersEl, `<span class="yt-truth-cnt-true">0 disputed</span>`);
      } else {
        scoreValEl.textContent = 'Checking...';
        scoreValEl.className = 'yt-truth-score-value';
        setSafeHtml(countersEl, '');
      }

      // Update Center Live Claim / Status section
      if (activeClaim) {
        const vLower = activeClaim.verdict.toLowerCase();
        barEl.className = `yt-truth-bar state-active-${vLower}`;
        barEl.title = 'Click to view claim details';

        verdictBadge.style.display = 'inline-block';
        verdictBadge.className = `yt-truth-verdict-badge verdict-${vLower}`;
        setTextIfChanged(
          verdictBadge,
          activeClaim.verdict === 'TRUE'
            ? '✓ TRUE'
            : activeClaim.verdict === 'FALSE'
            ? '✗ FALSE'
            : '⚠ QUESTIONABLE'
        );

        liveTimeEl.style.display = 'inline-block';
        setTextIfChanged(liveTimeEl, formatTime(activeClaim.startTime));

        // Short single-line headline only (never spills to a second line); click bar for full claim & explanation
        if (liveTextWrap) liveTextWrap.style.display = '';
        setTextIfChanged(liveClaimEl, getShortBarLabel(activeClaim));
        setTextIfChanged(liveExpEl, '');

        searchingPill.style.display = activeClaim.verifyingWithSearch ? 'inline-block' : 'none';
      } else {
        // Neutral slate state between claims when no factual claim is actively being evaluated
        barEl.className = 'yt-truth-bar state-neutral';
        barEl.title = 'Click to view all fact-checked claims';
        verdictBadge.style.display = 'none';
        liveTimeEl.style.display = 'none';
        searchingPill.style.display = 'none';
        if (liveTextWrap) liveTextWrap.style.display = '';

        if (STATE.error) {
          setTextIfChanged(liveClaimEl, `Error: ${STATE.error}`);
          setTextIfChanged(liveExpEl, '');
        } else if (metrics.checkedCount === 0 && STATE.isAnalyzing) {
          setTextIfChanged(liveClaimEl, 'Fact-checking video captions...');
          setTextIfChanged(liveExpEl, '');
        } else {
          setTextIfChanged(liveClaimEl, 'Listening for factual claims...');
          setTextIfChanged(liveExpEl, '');
        }
      }

      // Update Right Progress section
      const currentCov = findCoveringWindow(currentTime);
      if (STATE.isPaused) {
        spinnerEl.style.display = 'none';
        progressTextEl.textContent = `Paused`;
      } else if (STATE.isAnalyzing && STATE.activeWindowRange) {
        spinnerEl.style.display = 'inline-block';
        progressTextEl.textContent = `Checking ${formatTime(
          STATE.activeWindowRange.startTime
        )}–${formatTime(STATE.activeWindowRange.endTime)}`;
      } else if (currentCov) {
        spinnerEl.style.display = 'none';
        progressTextEl.textContent = `✓ Checked ${formatTime(
          currentCov.startTime
        )}–${formatTime(currentCov.endTime)}`;
      } else {
        spinnerEl.style.display = 'none';
        progressTextEl.textContent = `${metrics.checkedCount} window${
          metrics.checkedCount === 1 ? '' : 's'
        } checked`;
      }
    }

    expandBtn.textContent = STATE.drawerOpen
      ? `▲ Hide (${metrics.totalClaims})`
      : `▼ Claims (${metrics.totalClaims})`;

    pauseBtn.textContent = STATE.isPaused ? '▶ Resume' : '⏸ Pause';

    // Render Timeline Chunks & Ticks
    renderTimeline(mounted, duration);

    // Render Drawer if open
    if (STATE.drawerOpen) {
      drawerEl.classList.remove('hidden');
      renderDrawer(mounted, metrics, activeClaim);
    } else {
      drawerEl.classList.add('hidden');
    }
  }

  function renderTimeline(mounted, duration) {
    const chunksContainer = mounted.querySelector('#yt-truth-timeline-chunks');
    const ticksContainer = mounted.querySelector('#yt-truth-timeline-ticks');
    if (!chunksContainer || !ticksContainer || duration <= 0) return;

    // Render shaded segments for analyzed chunks
    const chunkHtml = [];
    for (const ch of Object.values(STATE.analyzedChunks)) {
      const left = Math.max(0, Math.min(100, (ch.startTime / duration) * 100));
      const width = Math.max(0.5, Math.min(100 - left, ((ch.endTime - ch.startTime) / duration) * 100));
      chunkHtml.push(
        `<div class="yt-truth-timeline-chunk" style="left:${left.toFixed(2)}%;width:${width.toFixed(
          2
        )}%;"></div>`
      );
    }
    setSafeHtml(chunksContainer, chunkHtml.join(''));

    // Render colored ticks for all claims
    const claims = getAllClaims();
    const tickHtml = [];
    for (const c of claims) {
      const left = Math.max(0, Math.min(99.4, (c.startTime / duration) * 100));
      const width = Math.max(
        0.5,
        Math.min(100 - left, ((c.endTime - c.startTime) / duration) * 100)
      );
      const vClass =
        c.verdict === 'TRUE'
          ? 'tick-true'
          : c.verdict === 'FALSE'
          ? 'tick-false'
          : 'tick-questionable';
      const title = `[${formatTime(c.startTime)}] ${c.verdict}: ${c.claimText} — ${c.explanation}`;
      tickHtml.push(
        `<div class="yt-truth-timeline-tick ${vClass}" data-start="${
          c.startTime
        }" data-claim-id="${escapeHtml(c.id)}" style="left:${left.toFixed(
          2
        )}%;width:${width.toFixed(2)}%;" title="${escapeHtml(title)}"></div>`
      );
    }
    setSafeHtml(ticksContainer, tickHtml.join(''));
  }

  function renderClaimCardHtml(c, singleModeFooterHtml = '') {
    const vLower = c.verdict.toLowerCase();
    const badgeLabel =
      c.verdict === 'TRUE'
        ? '✓ TRUE'
        : c.verdict === 'FALSE'
        ? '✗ FALSE'
        : '⚠ QUESTIONABLE';

    const methodLabel = c.verifyingWithSearch
      ? '🔍 Searching Google...'
      : c.searchVerified
      ? '🌐 Google Search Verified'
      : '⚡ Gemini Knowledge';

    const sourcesHtml =
      Array.isArray(c.sources) && c.sources.length > 0
        ? `<div class="yt-truth-card-sources">
            ${c.sources
              .map(
                (s) =>
                  `<a class="yt-truth-source-link" href="${escapeHtml(
                    s.url
                  )}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(
                    s.title || s.url
                  )}">🔗 ${escapeHtml(s.title || s.url)}</a>`
              )
              .join('')}
          </div>`
        : '';

    const searchQuery = String(c.claimText || '').trim().slice(0, 220);
    const googleSearchUrl = `https://www.google.com/search?q=${encodeURIComponent(searchQuery)}`;

    return `
      <div class="yt-truth-claim-card card-${vLower}" data-claim-id="${escapeHtml(c.id)}">
        <div class="yt-truth-card-top">
          <div class="yt-truth-card-left-meta">
            <button type="button" class="yt-truth-seek-btn" data-start="${
              c.startTime
            }" title="Jump to ${formatTime(c.startTime)}">
              ▶ ${formatTime(c.startTime)}
            </button>
            <span class="yt-truth-verdict-badge verdict-${vLower}">${badgeLabel}</span>
          </div>
          <span class="yt-truth-method-tag ${
            c.searchVerified ? 'web-verified' : ''
          }">${methodLabel}</span>
        </div>
        <div class="yt-truth-card-claim">"${escapeHtml(c.claimText)}"</div>
        <div class="yt-truth-card-explanation">${escapeHtml(c.explanation)}</div>
        ${sourcesHtml}
        <div class="yt-truth-card-actions">
          <span class="yt-truth-copy-wrap">
            <button type="button" class="yt-truth-card-action-btn yt-truth-copy-claim-btn" data-claim-id="${escapeHtml(
              c.id
            )}" title="Copy claim, explanation &amp; timestamp link">📋 Copy</button>
            <span class="yt-truth-action-status" role="status"></span>
          </span>
          <span class="yt-truth-copy-wrap">
            <button type="button" class="yt-truth-card-action-btn yt-truth-share-claim-btn" data-claim-id="${escapeHtml(
              c.id
            )}" title="Share this fact check">↗ Share</button>
            <span class="yt-truth-action-status" role="status"></span>
          </span>
          <a class="yt-truth-card-action-btn yt-truth-search-claim-link" href="${escapeHtml(
            googleSearchUrl
          )}" target="_blank" rel="noopener noreferrer" title="Search Google to learn more about this claim">🔍 Search Google ↗</a>
          <span class="yt-truth-copy-wrap">
            <button type="button" class="yt-truth-card-action-btn yt-truth-gemini-claim-btn" data-claim-id="${escapeHtml(
              c.id
            )}" title="Open Gemini and automatically send this claim to discuss">✨ Discuss in Gemini ↗</button>
            <span class="yt-truth-action-status" role="status"></span>
          </span>
        </div>
        ${singleModeFooterHtml}
      </div>
    `;
  }

  function renderDrawer(mounted, metrics, activeClaim) {
    const headerEl = mounted.querySelector('#yt-truth-drawer-header');
    const summaryEl = mounted.querySelector('#yt-truth-drawer-summary');
    const listEl = mounted.querySelector('#yt-truth-claims-list');
    const filterBtns = mounted.querySelectorAll('.yt-truth-filter-btn');

    const allClaims = getAllClaims();

    const currentViewKey = `${STATE.videoId}|${STATE.drawerMode}|${STATE.activeFilter}|${STATE.focusedClaimId}`;
    const isSameView = currentViewKey === lastDrawerViewKey;
    const preserveSelection =
      isSameView && (isPointerSelectingDrawer || hasActiveSelectionInside(listEl));

    // SINGLE-CLAIM FOCUS MODE: Show only the clicked/focused claim + a "More (All N claims)" button
    if (STATE.drawerMode === 'SINGLE') {
      const targetClaim =
        allClaims.find((c) => c.id === STATE.focusedClaimId) ||
        activeClaim ||
        null;

      if (targetClaim) {
        if (headerEl) headerEl.classList.add('hidden');
        if (!preserveSelection) {
          const footerHtml = `
            <div class="yt-truth-single-footer">
              <button type="button" class="yt-truth-more-btn" id="yt-truth-show-all-btn">
                More • Show all ${metrics.totalClaims} claims ▼
              </button>
              <button type="button" class="yt-truth-action-btn" id="yt-truth-close-single-btn">
                ✕ Close
              </button>
            </div>
          `;
          setSafeHtml(listEl, renderClaimCardHtml(targetClaim, footerHtml));
          lastDrawerViewKey = currentViewKey;
        }
        return;
      }
      // Fallback to ALL mode if no target claim exists
      STATE.drawerMode = 'ALL';
    }

    if (headerEl) headerEl.classList.remove('hidden');

    filterBtns.forEach((btn) => {
      const f = btn.getAttribute('data-filter');
      btn.classList.toggle('active', f === STATE.activeFilter);
      if (f === 'ALL') setTextIfChanged(btn, `All (${metrics.totalClaims})`);
      if (f === 'FALSE') setTextIfChanged(btn, `✗ False (${metrics.falseCount})`);
      if (f === 'QUESTIONABLE') setTextIfChanged(btn, `⚠ Questionable (${metrics.questionableCount})`);
      if (f === 'TRUE') setTextIfChanged(btn, `✓ True (${metrics.trueCount})`);
    });

    if (!metrics.isRelevant) {
      if (!hasActiveSelectionInside(summaryEl)) {
        setSafeHtml(
          summaryEl,
          `<strong>Not Applicable (N/A):</strong> This video was classified as <strong>${escapeHtml(
            STATE.irrelevantReason || 'Entertainment / Non-factual'
          )}</strong> (0% relevant for fact-checking).`
        );
      }
      if (!preserveSelection) {
        setSafeHtml(
          listEl,
          `<div class="yt-truth-empty-state">No factual claims to check in this video.</div>`
        );
        lastDrawerViewKey = currentViewKey;
      }
      return;
    }

    if (metrics.checkedCount === 0) {
      if (!hasActiveSelectionInside(summaryEl)) {
        setSafeHtml(summaryEl, `Analyzing video captions in parallel with playback...`);
      }
      if (!preserveSelection) {
        setSafeHtml(
          listEl,
          `<div class="yt-truth-empty-state">Extracting and verifying claims from current playback window...</div>`
        );
        lastDrawerViewKey = currentViewKey;
      }
      return;
    }

    if (!hasActiveSelectionInside(summaryEl)) {
      setSafeHtml(
        summaryEl,
        `<strong>${
          metrics.relevancePct ?? 0
        }% of analyzed content</strong> is relevant for fact-checking. Out of <strong>${
          metrics.totalClaims
        } claims</strong> checked across ${metrics.checkedCount} window${
          metrics.checkedCount === 1 ? '' : 's'
        }, the accuracy score is <strong>${
          metrics.accuracyPct !== null ? `${metrics.accuracyPct}%` : '100%'
        }</strong> (${metrics.trueCount} True, ${metrics.questionableCount} Questionable, ${
          metrics.falseCount
        } False).`
      );
    }

    let claims = allClaims;
    if (STATE.activeFilter !== 'ALL') {
      claims = claims.filter((c) => c.verdict === STATE.activeFilter);
    }

    if (claims.length === 0) {
      if (!preserveSelection) {
        setSafeHtml(
          listEl,
          `<div class="yt-truth-empty-state">No claims match the "${STATE.activeFilter}" filter yet.</div>`
        );
        lastDrawerViewKey = currentViewKey;
      }
      return;
    }

    if (!preserveSelection) {
      setSafeHtml(
        listEl,
        claims.map((c) => renderClaimCardHtml(c)).join('')
      );
      lastDrawerViewKey = currentViewKey;
    }

    // Highlight active claim in-place without rebuilding DOM (preserves text selection & scroll)
    const activeId = activeClaim ? activeClaim.id : null;
    listEl.querySelectorAll('.yt-truth-claim-card').forEach((cardEl) => {
      cardEl.classList.toggle('active-now', cardEl.getAttribute('data-claim-id') === activeId);
    });
  }

  /**
   * Check if `timeSec` is already covered by an analyzed window
   */
  function findCoveringWindow(timeSec) {
    for (const ch of Object.values(STATE.analyzedChunks)) {
      if (timeSec >= ch.startTime - 2 && timeSec <= ch.endTime + 2) {
        return ch;
      }
    }
    return null;
  }

  /**
   * Build an on-demand 15-minute window starting at `windowStartSec`
   * without overlapping any already-analyzed window ahead of it, and never checking backward.
   */
  function buildOnDemandWindow(windowStartSec) {
    if (!Array.isArray(STATE.segments) || STATE.segments.length === 0) return null;
    const windowDuration = STATE.settings.chunkDurationSec || 300; // 5 minutes default
    let maxEndSec = windowStartSec + windowDuration;

    // Don't overlap if there is already an analyzed window ahead of windowStartSec
    for (const ch of Object.values(STATE.analyzedChunks)) {
      if (ch.startTime > windowStartSec && ch.startTime < maxEndSec) {
        maxEndSec = ch.startTime;
      }
    }

    const windowSegments = STATE.segments.filter(
      (seg) => seg.end > windowStartSec && seg.start < maxEndSec
    );
    if (windowSegments.length === 0) return null;

    const actualStart = Math.max(0, Math.floor(Math.min(windowStartSec, windowSegments[0].start)));
    const actualEnd = Math.ceil(windowSegments[windowSegments.length - 1].end);
    const windowKey = `${actualStart}_${actualEnd}`;

    if (STATE.analyzedChunks[windowKey]) return null;

    return {
      index: windowKey,
      startTime: actualStart,
      endTime: actualEnd,
      segments: windowSegments
    };
  }

  /**
   * Determine if we need to analyze a window right now based on current playback position:
   *  - Case A: Current playback position is not inside any analyzed window -> check 15 mins starting from currentTime!
   *  - Case B: Current playback is within `lookaheadBufferSec` (60s) of the end of the current window -> prefetch next 15 mins!
   *  - Otherwise: Do NOTHING (zero API calls while watching inside an already-checked 15-min window).
   */
  function getNeededWindowAtCurrentTime() {
    if (!STATE.hasCaptions || !STATE.segments.length) return null;
    const lastVideoSegEnd = STATE.segments[STATE.segments.length - 1].end;
    const windowDuration = STATE.settings.chunkDurationSec || 300;

    // For Shorts or any video shorter than a single window, always check from 0:00 in 1 call
    // (Prevents checking only the last few seconds of a Short if refreshed near the end or during Shorts scroll)
    if (isShortsPage() || lastVideoSegEnd <= windowDuration) {
      if (Object.keys(STATE.analyzedChunks).length > 0) return null;
      return buildOnDemandWindow(0);
    }

    const currentTime = getCurrentTimeSec();
    const lookahead = STATE.settings.lookaheadBufferSec || 45;

    const covering = findCoveringWindow(currentTime);
    if (!covering) {
      return buildOnDemandWindow(currentTime);
    }

    // Only prefetch the next window if the user has watched up to within 60s of the end of the current window
    if (
      covering.endTime < lastVideoSegEnd - 5 &&
      currentTime >= covering.endTime - lookahead &&
      !findCoveringWindow(covering.endTime + 3)
    ) {
      return buildOnDemandWindow(covering.endTime);
    }

    return null;
  }

  /**
   * Wait until the YouTube <video> element has loaded metadata and settled its initial resume timestamp
   * (so starting a video in the middle reads the real middle timestamp, not 0:00).
   */
  async function waitForInitialPlaybackPosition(runToken) {
    // Shorts always start at 0:00 and are 15-60s long, so start checking immediately without delay
    if (isShortsPage()) {
      bindVideoListeners();
      return;
    }

    // Check if URL has explicit ?t= param first
    try {
      const urlT = new URL(window.location.href).searchParams.get('t');
      if (urlT) {
        const parsedT = parseInt(urlT.replace(/s$/i, ''), 10);
        if (parsedT > 0 && videoEl && videoEl.currentTime < 2) {
          await new Promise((r) => setTimeout(r, 500));
        }
      }
    } catch {
      // ignore
    }

    for (let attempt = 0; attempt < 16; attempt++) {
      if (runToken !== currentRunToken) return;
      bindVideoListeners();
      if (videoEl && videoEl.readyState >= 1) {
        // Give YouTube's player 550ms after metadata is ready to apply saved watch-history resume position
        await new Promise((r) => setTimeout(r, 550));
        return;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  /**
   * Analyzes AT MOST ONE 15-minute window needed for the current playback position, then stops.
   */
  async function maybeAnalyzeCurrentWindow(runToken) {
    if (runToken !== currentRunToken) return;
    if (STATE.isAnalyzing || STATE.isPaused || !STATE.hasCaptions || !STATE.isVideoRelevant) {
      scheduleRender();
      return;
    }

    const neededWindow = getNeededWindowAtCurrentTime();
    if (!neededWindow) {
      scheduleRender();
      return;
    }

    STATE.isAnalyzing = true;
    STATE.activeWindowRange = {
      startTime: neededWindow.startTime,
      endTime: neededWindow.endTime
    };
    scheduleRender();

    const isFirstChunk = Object.keys(STATE.analyzedChunks).length === 0;
    const resp = await chrome.runtime.sendMessage({
      type: 'ANALYZE_CHUNK',
      payload: {
        videoId: STATE.videoId,
        metadata: STATE.metadata,
        chunk: neededWindow,
        isFirstChunk,
        totalChunks: 1,
        languageCode: STATE.languageCode
      }
    });

    if (runToken !== currentRunToken) return;

    STATE.isAnalyzing = false;
    STATE.activeWindowRange = null;

    if (!resp || !resp.ok) {
      if (resp?.code === 'MISSING_API_KEY') {
        STATE.missingApiKey = true;
        STATE.drawerOpen = true;
      } else {
        STATE.error = resp?.error || 'Failed to analyze segment';
      }
      scheduleRender();
      return;
    }

    STATE.missingApiKey = false;
    STATE.error = null;
    if (resp.chunkResult) {
      STATE.analyzedChunks[neededWindow.index] = resp.chunkResult;
    }
    if (resp.videoCache) {
      STATE.isVideoRelevant = resp.videoCache.isVideoRelevant !== false;
      STATE.irrelevantReason = resp.videoCache.irrelevantReason || '';
    }
    scheduleRender();
  }

  async function refreshSettingsAndMaybeRestart() {
    if (!STATE.videoId) return;
    const cfgResp = await chrome.runtime.sendMessage({
      type: 'GET_CONFIG_AND_CACHE',
      videoId: STATE.videoId
    });
    if (cfgResp?.ok && cfgResp.settings) {
      STATE.settings = cfgResp.settings;
      STATE.missingApiKey = !cfgResp.settings.hasApiKey;
      if (!STATE.missingApiKey && STATE.hasCaptions && !STATE.isAnalyzing) {
        maybeAnalyzeCurrentWindow(currentRunToken);
      } else {
        scheduleRender();
      }
    }
  }

  function bindVideoListeners() {
    const adapter = getAdapter();
    const v = adapter
      ? adapter.findActiveVideoElement()
      : document.querySelector('video.html5-main-video, video');
    if (v && v !== videoEl) {
      videoEl = v;
      videoEl.addEventListener('timeupdate', () => {
        scheduleRender();
        if (!STATE.isAnalyzing && !STATE.isPaused && STATE.hasCaptions && STATE.isVideoRelevant) {
          if (getNeededWindowAtCurrentTime()) {
            maybeAnalyzeCurrentWindow(currentRunToken);
          }
        }
      });
      videoEl.addEventListener('seeked', () => {
        scheduleRender();
        if (!STATE.isAnalyzing && !STATE.isPaused && STATE.hasCaptions && STATE.isVideoRelevant) {
          if (getNeededWindowAtCurrentTime()) {
            maybeAnalyzeCurrentWindow(currentRunToken);
          }
        }
      });
    }
  }

  async function initForVideo(videoId) {
    const runToken = ++currentRunToken;
    STATE.videoId = videoId;
    STATE.metadata = null;
    STATE.hasCaptions = false;
    STATE.segments = [];
    STATE.chunks = [];
    STATE.analyzedChunks = {};
    STATE.isVideoRelevant = true;
    STATE.irrelevantReason = '';
    STATE.isAnalyzing = true;
    STATE.error = null;
    STATE.activeClaimId = null;

    ensureRootMounted();
    bindVideoListeners();
    scheduleRender();

    // 1. Load settings & cached chunks from service worker
    const cfgResp = await chrome.runtime.sendMessage({
      type: 'GET_CONFIG_AND_CACHE',
      videoId
    });
    if (runToken !== currentRunToken) return;

    if (cfgResp?.ok) {
      STATE.settings = cfgResp.settings || STATE.settings;
      STATE.missingApiKey = !STATE.settings.hasApiKey;
      STATE.isPaused = !STATE.settings.autoCheck;
      if (cfgResp.cache) {
        STATE.analyzedChunks = cfgResp.cache.chunks || {};
        STATE.isVideoRelevant = cfgResp.cache.isVideoRelevant !== false;
        STATE.irrelevantReason = cfgResp.cache.irrelevantReason || '';
      }
      scheduleRender();
    }

    // 2. Fetch video metadata + Closed Captions (CC) via Service Worker for YouTube IDs, with Page Bridge for Coursera/edX/fallback
    let transcriptData = null;
    const isYouTubeId =
      videoId &&
      !videoId.startsWith('coursera_') &&
      !videoId.startsWith('edx_') &&
      /^[a-zA-Z0-9_-]{8,15}$/.test(videoId);

    if (isYouTubeId) {
      try {
        const swResp = await chrome.runtime.sendMessage({
          type: 'FETCH_VIDEO_TRANSCRIPT',
          videoId
        });
        if (swResp?.ok && swResp.data?.hasCaptions && swResp.data.segments?.length > 0) {
          transcriptData = swResp.data;
        }
      } catch {
        // fallback to page bridge below
      }
    }

    if (runToken !== currentRunToken) return;

    if (!transcriptData) {
      const bridgeResp = await fetchVideoDataFromBridge(videoId);
      if (runToken !== currentRunToken) return;
      if (bridgeResp?.success && bridgeResp.data) {
        transcriptData = bridgeResp.data;
      } else {
        STATE.hasCaptions = false;
        STATE.isAnalyzing = false;
        STATE.error = bridgeResp?.error || 'Could not read YouTube player data.';
        scheduleRender();
        return;
      }
    }

    const { metadata, hasCaptions, languageCode, segments } = transcriptData;
    STATE.metadata = metadata;
    STATE.languageCode = languageCode || 'en';
    STATE.hasCaptions = Boolean(hasCaptions && segments && segments.length > 0);
    STATE.segments = segments || [];

    // If a previous cached run used a different caption track language (e.g. 'ar' vs 'en'), clear it automatically
    if (
      cfgResp?.cache?.languageCode &&
      cfgResp.cache.languageCode !== STATE.languageCode
    ) {
      await chrome.runtime.sendMessage({
        type: 'CLEAR_VIDEO_CACHE',
        videoId
      });
      STATE.analyzedChunks = {};
      STATE.isVideoRelevant = true;
      STATE.irrelevantReason = '';
    }

    if (!STATE.hasCaptions) {
      STATE.isAnalyzing = false;
      scheduleRender();
      return;
    }

    STATE.isAnalyzing = false;
    scheduleRender();

    if (STATE.missingApiKey) {
      scheduleRender();
      return;
    }

    // 3. Wait for YouTube's <video> player to settle its initial resume timestamp (e.g. starting mid-video),
    //    then analyze ONLY the single 15-minute window starting at currentTime!
    await waitForInitialPlaybackPosition(runToken);
    if (runToken !== currentRunToken) return;
    maybeAnalyzeCurrentWindow(runToken);
  }

  function checkCurrentPage() {
    bindVideoListeners();
    ensureRootMounted();
    const vid = getWatchVideoId();
    if (vid && vid !== STATE.videoId) {
      initForVideo(vid);
    } else if (!vid && STATE.videoId) {
      STATE.videoId = null;
      currentRunToken++;
    }
  }

  // Listen for SPA navigation events (YouTube, Coursera, edX) and fullscreen/theater transitions
  window.addEventListener('yt-navigate-finish', () => {
    setTimeout(checkCurrentPage, 150);
  });
  window.addEventListener('popstate', () => {
    setTimeout(checkCurrentPage, 250);
  });

  // Periodic sync for iframe-wrapped players (e.g. edX YouTube-embed wrapper without local <video>)
  setInterval(() => {
    if (!STATE.videoId) return;
    bindVideoListeners();
    if (!videoEl) {
      scheduleRender();
      if (!STATE.isAnalyzing && !STATE.isPaused && STATE.hasCaptions && STATE.isVideoRelevant) {
        if (getNeededWindowAtCurrentTime()) {
          maybeAnalyzeCurrentWindow(currentRunToken);
        }
      }
    }
  }, 600);

  document.addEventListener('fullscreenchange', () => {
    scheduleRender();
  });

  // Observe DOM for player availability & theater mode switches
  const observer = new MutationObserver(() => {
    checkCurrentPage();
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['theater']
  });

  checkCurrentPage();
})();
