// chat-view.js — Phase 1 (P1.4): one ChatView per open chat tab.
//
// The old design had a single global chat pane in renderer.js: one messagesEl,
// one inputEl, one attachments[], one thinking state, one busy/queue state — so
// only one chat could be "the" chat at a time. This class replaces that with
// ONE instance per open chat tab: each owns its own cloned DOM (from the
// #chat-pane-template in index.html) and ALL of the per-chat state
// (messages, input, attachments, @-menu, streaming bubble, thinking segment,
// running tools, busy/queue, approval banner, group bar, context meter).
//
// The main process is fully per-chat (ChatRuntimeRegistry; chatId stamped on
// every UIEvent — see emit() in index.ts), so handleEvent() is the body of the
// old global onUIEvent switch — now operating on THIS view's DOM/state. Events
// for other chats are routed to their own views by renderer.js's router; a
// background tab keeps receiving events even while hidden (D1).
//
// Shared helpers (renderMarkdownInto, makeAvatarEl, agentAvatarEl, openLightbox,
// summarizeToolArgs, toolStatusLabel, appendToolResult, formatElapsed, …) stay
// top-level in renderer.js. Both files are classic scripts, so those globals are
// visible here at call time (this file loads BEFORE renderer.js; its methods
// only run after both are loaded).

(function () {
  'use strict';

  const NEAR_BOTTOM_PX = 60; // auto-scroll "pinned to bottom" threshold (px)
  const THINKING_NEAR_BOTTOM_PX = 40; // thinking body: follow while within this of the bottom

  /** The group-chat pass marker — same strict check as multi-agent.ts. A
   *  [PASS] turn is never rendered as a bubble and never read aloud
   *  (Item 7, passing.png). */
  function isPassMarkerText(t) {
    return String(t ?? '').trim().toLowerCase() === '[pass]';
  }

  /**
   * One open chat tab. `containerEl` is the persistent .panel-container of the
   * dockable panel `chat:<chatId>` (created by docking.js). `callbacks` are
   * hooks into renderer.js's global concerns (thinking window panel, context
   * panel meter, chat-list refresh, rotation handling).
   */
  class ChatView {
    constructor(chatId, callbacks = {}) {
      this.chatId = chatId; // the id at creation time (stable for the view)
      this.meta = null; // current ChatMeta (title/attachments/group)
      this.callbacks = callbacks;

      // --- DOM refs (assigned in build()) ---
      this.el = null; // root .chat-view element
      this.messagesEl = null;
      this.scrollToBottomBtn = null;
      this.inputEl = null;
      this.sendBtn = null;
      this.stopBtn = null;
      this.banner = null;
      this.bannerText = null;
      // D9 (item 27): approval countdown state. The MAIN-side PermissionGate
      // timer is authoritative (it auto-denies on expiry); these fields only
      // drive the mirrored "auto-deny in mm:ss" display. pausedMs accumulates
      // hover-pause time so the displayed remaining never drifts from main.
      this.bannerCountdown = null;
      this.countdownTotalMs = 0; // effective wait (0 = indefinite, no countdown)
      this.countdownStartedAt = 0; // Date.now() when the current unpaused segment began
      this.pausedMs = 0; // time banked while the banner was hovered
      this.countdownPaused = false;
      this.btnAllow = null;
      this.btnDeny = null;
      this.btnAuto = null;
      this.statusBar = null;
      this.statusText = null;
      this.statusTimer = null;
      this.memoryChipEl = null;
      this.contextChipEl = null;
      this.agentChipEl = null;
      this.queueIndicator = null;
      this.queueList = null;
      this.busyPrompt = null;
      this.busyPromptMsg = null;
      this.btnBusyInterrupt = null;
      this.btnBusyQueue = null;
      this.btnBusyWait = null;
      this.attachmentChipsEl = null;
      this.btnAttach = null;
      this.atMenuEl = null;
      this.slashMenuEl = null; // Item 16 (D3): slash-command menu
      this.groupBarEl = null;
      this.groupFloorChipEl = null;
      this.groupSpeakingChipEl = null;
      this.groupControlsEl = null;
      this.btnGroupToggle = null;
      this.groupStrategySel = null;
      this.groupHandlingSel = null;
      this.groupMembersEl = null;
      this.groupAddMemberSel = null;
      this.btnGroupAddMember = null;
      this.contextMeterEl = null;
      this.contextMeterFill = null;
      this.contextMeterText = null;
      this.contextMeterGaugeEl = null; // Item 23: right-edge vertical percent gauge
      this.contextMeterGaugeFill = null;
      // ST-style rework: per-chat main-character selector (🎭 button + popover).
      this.charBarEl = null;
      this.btnCharSelect = null;
      this.charPopoverEl = null;

      // --- Per-chat state (was global in renderer.js) ---
      this.currentAssistantEl = null;
      this.currentAssistantBody = null;
      this.currentAssistantRaw = '';
      this.streamRenderTimer = null;
      this.pendingTtftMs = null;
      this.pendingApprovalId = null;

      // Thinking (item 20: per-chat, so background chats can't interleave).
      this.thinkingTaskText = ''; // whole task's thinking (feeds the window panel)
      this.thinkingSegmentText = ''; // current LLM-call segment (bubble)
      this.thinkingStreaming = false;
      this.thinkingBubbleEl = null;
      this.thinkingBubbleBody = null;
      this.thinkingRenderTimer = null;

      this.runningTools = new Map(); // ToolCall.id -> running tool entry el
      this.agentBusy = false;
      this.busyPromptText = null;
      this.queuedMessages = []; // mirror of main's FIFO for THIS chat
      this.pendingUserBubbles = 0; // queued/interrupted messages awaiting task-start

      this.pinnedToBottom = true;
      // Item 14/24: scroll bookkeeping for the outer view's direction-aware
      // pin release. (The inner thinking body no longer needs follow-state —
      // it is re-asserted position-based on every render tick.)
      this._lastScrollTop = 0;          // last messagesEl.scrollTop
      this.currentSpeaker = null; // group chat: who is speaking (for attribution)

      this.attachments = []; // pending AttachmentInfo[] (chips above the input)
      this.atMenuOpen = false;
      this.atMenuItems = [];
      this.atMenuSelected = 0;

      // Item 16 (D3): slash-command menu state (per-tab, mirrors the @-menu).
      this.slashMenuOpen = false;
      this.slashMenuItems = [];
      this.slashMenuSelected = 0;
      this.lastContextUsage = null; // { used, max } — last context-usage for THIS chat

      this.busyStartedAt = null;
      this.busyTimerInterval = null;
      this.countdownTimerInterval = null; // D9 (item 27): approval countdown ticker
      this.chipTimers = new Map(); // transient chip fade timers (memory/context/agent)
      this.contextNoticeTimer = null;

      this._ro = null; // ResizeObserver on messagesEl (auto-scroll re-assert)
      this._built = false;

      // ST-style rework: character-selector state. The popover lists the whole
      // store (cached in renderer.js's charactersCache); only ONE view may have
      // it open at a time — opening one closes any other (renderer helper).
      this._charPopoverOpen = false;
    }

    // ------------------------------------------------------------------ build
    /** Clone the template into the panel container and wire every listener. */
    build(containerEl, chat) {
      if (this._built) return;
      this._built = true;
      const tpl = document.getElementById('chat-pane-template');
      const frag = tpl.content.cloneNode(true);
      // The template has several top-level children (messages-wrap, group-bar,
      // status-bar, …) — wrap them all in ONE .chat-view root so the CSS that
      // used to target #chat-pane now targets .chat-view.
      const el = document.createElement('div');
      el.className = 'chat-view';
      while (frag.firstElementChild) el.appendChild(frag.firstElementChild);
      containerEl.appendChild(el);
      this.el = el;
      // Tag the root so shared helpers (message edit/delete controls) can
      // resolve which chat a bubble belongs to.
      el._chatView = this;

      // Resolve every element (ids are unique per clone — each exists once in
      // the template, so each clone has its own copies).
      const q = (id) => el.querySelector('#' + id);
      this.messagesEl = q('messages');
      this.scrollToBottomBtn = q('btn-scroll-bottom');
      this.inputEl = q('input');
      this.sendBtn = q('btn-send');
      this.stopBtn = q('btn-stop');
      this.banner = q('approval-banner');
      this.bannerText = q('approval-text');
      this.bannerCountdown = q('approval-countdown'); // D9 (item 27)
      this.btnAllow = q('btn-allow');
      this.btnDeny = q('btn-deny');
      this.btnAuto = q('btn-auto');
      // Terminal approval rework (spec §5): four-button banner for terminal tool
      // requests. Shows FULL command, segments, and editable proposed rules with
      // checkboxes. The existing three-button banner is for non-terminal tools.
      this.terminalBanner = q('terminal-approval-banner');
      this.terminalCommand = q('terminal-approval-command');
      this.terminalCountdown = q('terminal-approval-countdown');
      this.terminalSegments = q('terminal-approval-segments');
      this.btnTerminalAllow = q('btn-terminal-allow');
      this.btnTerminalDeny = q('btn-terminal-deny');
      this.btnTerminalAlways = q('btn-terminal-always');
      this.btnTerminalNever = q('btn-terminal-never');
      this.terminalReasonSection = q('terminal-approval-reason');
      this.terminalNeverReason = q('terminal-never-reason');
      this.statusBar = q('status-bar');
      this.statusText = q('status-text');
      this.statusTimer = q('status-timer');
      this.memoryChipEl = q('memory-chip');
      this.contextChipEl = q('context-chip');
      this.agentChipEl = q('agent-chip');
      this.queueIndicator = q('queue-indicator');
      this.queueList = q('queue-list');
      this.busyPrompt = q('busy-prompt');
      this.busyPromptMsg = q('busy-prompt-msg');
      this.btnBusyInterrupt = q('btn-busy-interrupt');
      this.btnBusyQueue = q('btn-busy-queue');
      this.btnBusyWait = q('btn-busy-wait');
      this.attachmentChipsEl = q('attachment-chips');
      this.btnAttach = q('btn-attach');
      this.atMenuEl = q('at-menu');
      this.slashMenuEl = q('slash-menu'); // Item 16 (D3): slash-command menu
      this.groupBarEl = q('group-bar');
      this.groupFloorChipEl = q('group-floor-chip');
      this.groupSpeakingChipEl = q('group-speaking-chip');
      this.groupControlsEl = q('group-controls');
      this.btnGroupToggle = q('btn-group-toggle');
      this.groupStrategySel = q('group-strategy');
      this.groupHandlingSel = q('group-handling');
      this.groupMembersEl = q('group-members');
      this.groupAddMemberSel = q('group-add-member');
      this.btnGroupAddMember = q('btn-group-add-member');
      this.contextMeterEl = q('context-meter');
      this.contextMeterFill = q('context-meter-fill');
      this.contextMeterText = q('context-meter-text');
      this.contextMeterGaugeEl = q('context-meter-gauge'); // Item 23
      this.contextMeterGaugeFill = q('context-meter-gauge-fill');
      this.charBarEl = q('char-bar');
      this.btnCharSelect = q('btn-char-select');
      this.charPopoverEl = q('char-popover');

      this._wire();
      if (chat) this.meta = chat;
      this._updateCharBar();
    }

    /** Wire all event listeners onto this view's own elements. */
    _wire() {
      // --- Auto-scroll (pinned-to-bottom only) ---
      this.messagesEl.addEventListener('scroll', () => this._updateScrollButton());
      this.scrollToBottomBtn.addEventListener('click', () => this._scrollToBottom());
      if (typeof ResizeObserver !== 'undefined') {
        this._ro = new ResizeObserver(() => {
          if (!this.pinnedToBottom) return;
          requestAnimationFrame(() => {
            if (this.pinnedToBottom) {
              this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
            }
            this._updateScrollButton();
          });
        });
        this._ro.observe(this.messagesEl);
      }

      // --- Input / send / stop ---
      this.sendBtn.addEventListener('click', () => this.send());
      this.inputEl.addEventListener('keydown', (ev) => {
        if (this.atMenuOpen) {
          if (ev.key === 'ArrowDown') { ev.preventDefault(); this._atMenuMove(1); return; }
          if (ev.key === 'ArrowUp') { ev.preventDefault(); this._atMenuMove(-1); return; }
          if (ev.key === 'Enter' || ev.key === 'Tab') { ev.preventDefault(); this._atMenuSelect(); return; }
          if (ev.key === 'Escape') { ev.preventDefault(); this._atMenuClose(); return; }
        }
        // Item 16 (D3): the slash-command menu mirrors the @-menu interaction.
        // It only opens at the start of a line, so it can never be active at
        // the same time as the @-menu — but keep the branches independent.
        if (this.slashMenuOpen) {
          if (ev.key === 'ArrowDown') { ev.preventDefault(); this._slashMenuMove(1); return; }
          if (ev.key === 'ArrowUp') { ev.preventDefault(); this._slashMenuMove(-1); return; }
          if (ev.key === 'Enter' || ev.key === 'Tab') { ev.preventDefault(); this._slashMenuSelect(); return; }
          if (ev.key === 'Escape') { ev.preventDefault(); this._slashMenuClose(); return; }
        }
        if (ev.key === 'Enter') {
          // Item 35: modifier+Enter inserts a newline EXPLICITLY (splice '\n'
          // at the caret) instead of relying on the textarea's default
          // behavior, which regressed — Ctrl/Cmd/Shift+Enter never sends.
          if (ev.ctrlKey || ev.metaKey || ev.shiftKey) {
            ev.preventDefault();
            const start = this.inputEl.selectionStart ?? this.inputEl.value.length;
            const end = this.inputEl.selectionEnd ?? start;
            const v = this.inputEl.value;
            this.inputEl.value = v.slice(0, start) + '\n' + v.slice(end);
            const pos = start + 1;
            this.inputEl.selectionStart = this.inputEl.selectionEnd = pos;
            return;
          }
          // Plain Enter sends.
          ev.preventDefault();
          this.send();
        }
      });
      this.inputEl.addEventListener('input', () => {
        this._atMenuUpdate();
        this._slashMenuUpdate(); // Item 16 (D3)
      });
      this.inputEl.addEventListener('blur', () => {
        setTimeout(() => {
          this._atMenuClose();
          this._slashMenuClose();
        }, 150); // mousedown on an item re-focuses first
      });
      this.stopBtn.addEventListener('click', () => window.assistant.interrupt(this.chatId));

      // --- Approval banner (per-chat) ---
      this.btnAllow.addEventListener('click', () => this._respondApproval('allow'));
      this.btnDeny.addEventListener('click', () => this._respondApproval('deny'));
      this.btnAuto.addEventListener('click', () => this._respondApproval('always'));
      // D9 (item 27): hovering the banner pauses the auto-deny countdown;
      // leaving resumes it. The MAIN-side gate timer is authoritative — these
      // calls keep its countdown in lockstep with the mirrored display, so a
      // user who hovers to read gets the full wait time back.
      this.banner.addEventListener('mouseenter', () => this._pauseCountdown());
      this.banner.addEventListener('mouseleave', () => this._resumeCountdown());

      // --- Terminal approval rework (spec §5): four-button banner ---
      this.btnTerminalAllow.addEventListener('click', () => this._respondTerminalApproval('allow'));
      this.btnTerminalDeny.addEventListener('click', () => this._respondTerminalApproval('deny'));
      this.btnTerminalAlways.addEventListener('click', () => this._respondTerminalApproval('always'));
      this.btnTerminalNever.addEventListener('click', () => this._respondTerminalApproval('never'));
      // Hover to pause the terminal approval countdown (same as the non-terminal banner).
      this.terminalBanner.addEventListener('mouseenter', () => this._pauseTerminalCountdown());
      this.terminalBanner.addEventListener('mouseleave', () => this._resumeTerminalCountdown());

      // --- Busy prompt (per-chat; D7) ---
      this.btnBusyInterrupt.addEventListener('click', () => {
        if (!this.busyPromptText) return;
        const preserve =
          this.el.querySelector('input[name="busy-preserve"]:checked')?.value === 'preserve';
        const text = this.busyPromptText;
        this.inputEl.value = '';
        this._hideBusyPrompt();
        this.pendingUserBubbles += 1; // the bubble appears when the task starts
        window.assistant.interruptAndRun(text, preserve, this.chatId);
      });
      this.btnBusyQueue.addEventListener('click', () => {
        if (!this.busyPromptText) return;
        const text = this.busyPromptText;
        this.inputEl.value = '';
        this._hideBusyPrompt();
        this.pendingUserBubbles += 1;
        window.assistant.queueMessage(text, this.chatId);
      });
      this.btnBusyWait.addEventListener('click', () => {
        this.inputEl.value = '';
        this._hideBusyPrompt();
      });
      this.queueIndicator.addEventListener('click', () => {
        this.queueList.classList.toggle('hidden');
      });

      // --- Attachments (per-chat) ---
      this.btnAttach.addEventListener('click', async () => {
        try {
          const picked = await window.assistant.pickFiles();
          if (picked.length) this._addPendingAttachments(picked);
        } catch { /* dialog closed */ }
      });
      this.inputEl.addEventListener('paste', (ev) => this._onPaste(ev));

      // --- Drag & drop files onto THIS chat's pane (item 6) ---
      let dragDepth = 0;
      const hasFiles = (ev) => ev.dataTransfer && [...ev.dataTransfer.types].includes('Files');
      this.el.addEventListener('dragenter', (ev) => {
        if (!hasFiles(ev)) return;
        ev.preventDefault();
        dragDepth += 1;
        const di = document.getElementById('drop-indicator');
        if (di) di.classList.remove('hidden');
      });
      this.el.addEventListener('dragover', (ev) => {
        if (!hasFiles(ev)) return;
        ev.preventDefault(); // required to allow a drop
        ev.dataTransfer.dropEffect = 'copy';
      });
      this.el.addEventListener('dragleave', (ev) => {
        if (!hasFiles(ev)) return;
        dragDepth = Math.max(0, dragDepth - 1);
        if (dragDepth === 0) {
          const di = document.getElementById('drop-indicator');
          if (di) di.classList.add('hidden');
        }
      });
      this.el.addEventListener('drop', async (ev) => {
        if (!hasFiles(ev) || ev.dataTransfer.files.length === 0) return;
        ev.preventDefault();
        dragDepth = 0;
        const di = document.getElementById('drop-indicator');
        if (di) di.classList.add('hidden');
        const files = [...ev.dataTransfer.files];
        const paths = [];
        for (const f of files) {
          let p = '';
          try {
            if (window.assistant.getPathForFile) p = window.assistant.getPathForFile(f) || '';
          } catch { /* fall through */ }
          if (!p && f.path) p = f.path;
          if (p) paths.push(p);
        }
        if (!paths.length) return;
        try {
          const infos = await window.assistant.dropFiles(paths);
          if (infos && infos.length) this._addPendingAttachments(infos);
        } catch (e) {
          console.warn('[drop] could not attach dropped files:', e);
        }
      });

      // --- Chat links open in the system browser ---
      this.messagesEl.addEventListener('click', (e) => {
        const a = e.target.closest('a');
        if (a && a.href) {
          e.preventDefault();
          window.assistant.openExternal(a.href);
        }
      });

      // --- Group controls (per-chat; only visible for spawned/group chats) ---
      this.btnGroupToggle.addEventListener('click', () => {
        this.groupControlsEl.classList.toggle('hidden');
      });
      this.groupStrategySel.addEventListener('change', () => {
        this._saveGroupSettings({ strategy: this.groupStrategySel.value });
      });
      this.groupHandlingSel.addEventListener('change', () => {
        this._saveGroupSettings({ handling: this.groupHandlingSel.value });
      });
      // ST rework (complaint 2): explicit add — a dedicated IPC call in main
      // (chat:add-member) validates the character, updates participants +
      // order, posts the join notice and emits group-updated.
      this.btnGroupAddMember.addEventListener('click', async () => {
        const name = this.groupAddMemberSel.value;
        if (!name || !this.meta) return;
        try {
          const updated = await window.assistant.chatAddMember(this.chatId, name);
          if (updated) {
            this.meta = updated;
            this._updateCharBar();
            this._updateGroupBarVisibility();
          } else {
            this._addSystemNotice(`Could not add ${name} (unknown character?).`);
          }
        } catch (e) {
          this._addSystemNotice(`Failed to add member: ${e?.message ?? e}`);
        }
      });

      // --- Speech (per-view buttons; the recording state is global in
      //     renderer.js — it inserts into THIS view's input) ---
      // NOTE: `q` is a constructor-local helper and NOT in scope here — query
      // this.el directly.
      const micBtn = this.el.querySelector('#btn-mic');
      if (micBtn && window.__speechMicClick) {
        micBtn.addEventListener('click', () => window.__speechMicClick(this.inputEl, micBtn));
      }
      const ttsBtn = this.el.querySelector('#btn-tts');
      if (ttsBtn && window.__speechTtsClick) {
        ttsBtn.addEventListener('click', () => window.__speechTtsClick(ttsBtn));
      }

      // --- ST-style rework: per-chat character selector ---
      this.btnCharSelect.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (this._charPopoverOpen) this._closeCharPopover();
        else this._openCharPopover();
      });
      // Rows are rendered dynamically — delegate on the popover element.
      this.charPopoverEl.addEventListener('click', (ev) => {
        const row = ev.target.closest('.char-row');
        if (!row || !row.dataset.name) return;
        this._selectCharacter(row.dataset.name);
      });
    }

    // ------------------------------------------------- character selector (ST)
    /** The chat's current main character name (fallback: the legacy assistant). */
    _currentCharName() {
      const id = this.meta?.characterId;
      if (id && window.charactersCache?.some((c) => c.name === id)) return id;
      // No stored character yet (pre-migration) → the legacy fallback name.
      return window.personaName || MAIN_AGENT_POOL_NAME;
    }

    /** Show/hide the bar + refresh the button label for this chat's character. */
    async _updateCharBar() {
      if (!this.charBarEl) return;
      const list = await ensureCharacters();
      // Hidden until the store has at least one character (pre-migration →
      // legacy neutral behavior, no bar).
      this.charBarEl.classList.toggle('hidden', list.length === 0);
      this.btnCharSelect.textContent = `🎭 ${this._currentCharName()}`;
      if (this._charPopoverOpen) this._renderCharPopover();
    }

    async _openCharPopover() {
      await ensureCharacters();
      window.closeAllCharPopovers?.(this); // only one popover open at a time
      this._charPopoverOpen = true;
      this._renderCharPopover();
      this.charPopoverEl.classList.remove('hidden');
    }

    _closeCharPopover() {
      this._charPopoverOpen = false;
      if (this.charPopoverEl) this.charPopoverEl.classList.add('hidden');
    }

    /** Render the popover rows from the cached character list. */
    _renderCharPopover() {
      const list = window.charactersCache || [];
      const current = this._currentCharName();
      this.charPopoverEl.innerHTML = '';
      for (const c of list) {
        const row = document.createElement('div');
        row.className = 'char-row' + (c.name === current ? ' current' : '');
        row.dataset.name = c.name;
        const av = characterAvatarEl(c);
        const info = document.createElement('div');
        const nm = document.createElement('div');
        nm.className = 'char-name';
        nm.textContent = c.name;
        const ds = document.createElement('div');
        ds.className = 'char-desc';
        ds.textContent = c.description || '';
        info.appendChild(nm);
        info.appendChild(ds);
        row.appendChild(av);
        row.appendChild(info);
        this.charPopoverEl.appendChild(row);
      }
    }

    /** Pick a character: main persists + emits character-changed (which
         re-labels every open view of this chat via handleEvent). */
    async _selectCharacter(name) {
      this._closeCharPopover();
      const updated = await window.assistant.chatSetCharacter(this.chatId, name);
      if (updated) {
        // Immediate local update (the UIEvent also arrives — idempotent).
        this.meta = updated;
        this.btnCharSelect.textContent = `🎭 ${name}`;
        document.title = `Assistant — ${name}`;
        this._updateGroupBarVisibility();
      }
    }

    // ------------------------------------------------------------- chat open
    /** Set the view's ChatMeta and refresh group-bar visibility. */
    setMeta(chat) {
      if (chat) this.meta = chat;
      this._updateGroupBarVisibility();
      this._updateCharBar();
    }

    /**
     * Restore a persisted chat into this view: clear the messages area and
     * re-render every stored message. `previews` maps attachment id → data URL
     * (main's chatPayload shape); it is joined with chat.attachments to build
     * the name → preview map used for evicted-image placeholders.
     */
    async restore(chat, previews) {
      if (!chat) return;
      // The assistant bubble avatars resolve from the unified character
      // store — make sure it is loaded BEFORE rendering so restored bubbles get
      // their portraits on the first paint (otherwise they fall back to initials
      // until the cache lands and refreshChatAvatars() re-applies them).
      await ensureCharacters();
      this.meta = chat;
      this.messagesEl.innerHTML = '';
      // Item 14: the messages area is cleared + re-rendered — resync the
      // scroll bookkeeping (scrollTop resets to 0).
      this._lastScrollTop = 0;
      this._finalizeStream();
      this._clearThinking();

      // name → preview (for evicted-image placeholders that name the attachment).
      const previewsByName = new Map();
      for (const ref of chat.attachments || []) {
        const url = previews && previews[ref.id];
        if (url && ref.name) previewsByName.set(ref.name, url);
      }

      // Persisted messages carry no per-message timestamp — use the chat's.
      const ts = chat.updatedAt || Date.now();
      for (const m of chat.messages || []) {
        if (!m || !m.role) continue;
        // Silent per-turn tool-use notes (group chat): LLM-context only —
        // never a bubble, even on restore.
        if (m.hiddenFromUI) continue;
        if (m.role === 'user') {
          this._renderRestoredUserMessage(m, previewsByName, ts);
        } else if (m.role === 'assistant') {
          const text = messageText(m.content);
          // Item 4: the agent name line is ALWAYS shown on assistant bubbles —
          // 1-on-1 chats attribute to the main agent's display name.
          // Item 25 (D13): strip internal task ids from restored assistant
          // text (HANDOFF/REPORT blocks carry "(id: t-…)"); timer ids are
          // stripped too (item 25-timer). Item 7: a [PASS] turn is never a
          // bubble (multi-agent.ts doesn't persist them — defensive skip).
          if (text.trim() && !isPassMarkerText(text)) this._renderRestoredAssistantMessage(stripIdRefs(text), ts, m.name, m.id);
          // Tool results are separate role:'tool' messages matched by tool_call_id.
          if (Array.isArray(m.tool_calls)) {
            for (const tc of m.tool_calls) {
              const res = (chat.messages || []).find(
                (t) => t.role === 'tool' && t.tool_call_id === tc.id
              );
              this._renderRestoredToolEntry(
                tc,
                res ? { content: res.content, isError: false } : null,
                ts
              );
            }
          }
        }
        // role 'tool' messages are rendered with their call (above).
      }
      this._updateGroupBarVisibility();
      this._updateCharBar();
      this._scrollToBottom();
    }

    /** Re-apply avatars to every bubble (persona name / agent pool changed). */
    refreshAvatars() {
      if (!this.messagesEl) return;
      for (const el of this.messagesEl.querySelectorAll('.msg.user, .msg.assistant')) {
        const role = el.classList.contains('user') ? 'user' : 'assistant';
        // The assistant bubble's avatar may be the agent portrait (.agent-avatar)
        // or a legacy user/assistant avatar (.msg-avatar) — replace either.
        const old = el.querySelector(':scope > .msg-avatar, :scope > .agent-avatar');
        // Item 30: assistant bubbles carry the AGENT's portrait (agentAvatarEl)
        // — the agent name line inside the bubble tells us which one. User
        // bubbles keep the global user avatar (makeAvatarEl).
        const av = role === 'assistant'
          ? agentAvatarEl(el.querySelector('.msg-agent-name')?.textContent || MAIN_AGENT_POOL_NAME)
          : makeAvatarEl('user');
        if (old) old.replaceWith(av);
        else el.prepend(av);
      }
    }

    // --------------------------------------------------------------- sending
    /** Send the input's text to THIS chat's runtime (main keys it by chatId). */
    send() {
      const text = this.inputEl.value.trim();
      if (!text) return;
      if (this.agentBusy) {
        // D7: busy — show the per-chat busy prompt (interrupt / queue / wait).
        this._showBusyPrompt(text);
        return;
      }
      this.inputEl.value = '';
      const good = this.attachments.filter((a) => !a.error);
      // Item 11 (dedup): one ref per unique attachment id.
      const seenIds = new Set();
      const refs = [];
      for (const a of good) {
        if (seenIds.has(a.id)) continue;
        seenIds.add(a.id);
        refs.push({ id: a.id, name: a.name, kind: a.kind, path: a.path });
      }
      const meta = good.map((a) => ({ id: a.id, name: a.name, kind: a.kind, previewUrl: a.previewUrl, path: a.path }));
      // Item 10: parse @<name> refs BEFORE clearing the pending chips.
      const referenced = this._parseAttachmentRefs(text);
      this._addUserMessage(text, meta.length ? meta : undefined);
      this.attachments = [];
      this._renderAttachmentChips();
      window.assistant.runTask(
        text,
        this.chatId,
        refs.length ? refs : undefined,
        referenced.length ? referenced : undefined
      );
    }

    // ------------------------------------------------------------- UI events
    /**
     * The body of the old global onUIEvent switch — now per-chat. renderer.js's
     * router dispatches every chat-scoped event to its view here. `e.chatId` is
     * always present (main stamps it; P1.2c).
     */
    handleEvent(e) {
      switch (e.type) {
        case 'task-start': {
          this._setBusy(true);
          this._setLabel('Thinking…');
          this._clearThinking();
          if (this.pendingUserBubbles > 0) {
            this.pendingUserBubbles -= 1;
            this._addUserMessage(e.message, e.attachments);
          }
          break;
        }
        case 'thinking': {
          // Item 15: the event carries agentName — label the bubble "<name>".
          this._appendThinkingDelta(e.text, e.agentName);
          break;
        }
        case 'delta': {
          // Fix 4: a new speaker started (agent-turn 'start' set currentSpeaker)
          // — finalize the previous speaker's bubble so its TTS session flushes
          // under ITS voice before this one begins.
          if (!this.currentAssistantEl && this.currentAssistantBody) this._finalizeStream();
          this._setLabel('Streaming…');
          if (!this.currentAssistantEl) {
            // First delta of this turn: create the bubble. Item 4: attribute to
            // the current speaker (group chats) or the main agent's name.
            const name = this.currentSpeaker || MAIN_AGENT_POOL_NAME;
            this.currentAssistantEl = this._addAssistantMessage('', undefined, name);
            this.currentAssistantBody = this.currentAssistantEl.querySelector('.msg-body');
            this.currentAssistantRaw = '';
            this._closeThinkingSegment(); // the segment is done (bubble stays collapsed)
          }
          this.currentAssistantRaw += e.text;
          // TTS auto-read: feed streaming text to the per-chat speech queue
          // (no-op unless TTS + auto-read are both on). Fix 4: pass the
          // bubble's speaker so the session resolves their per-character voice.
          window.__ttsOnDelta?.(this.chatId, e.text, this.currentAssistantEl?.querySelector('.msg-agent-name')?.textContent || null);
          this._scheduleStreamRender();
          break;
        }
        case 'first-token': {
          this.pendingTtftMs = e.ms; // consumed at bubble creation (meta line)
          break;
        }
        case 'tool-start': {
          let args = {};
          try { args = e.call.function.arguments ? JSON.parse(e.call.function.arguments) : {}; } catch { /* {} */ }
          this._setLabel(toolStatusLabel(e.call.function.name, args));
          this._startToolEntry(e.call);
          this._finalizeStream(); // a new assistant turn may follow the tool results
          this._closeThinkingSegment();
          break;
        }
        case 'tool-end': {
          this._setLabel('Thinking…');
          this._addToolMessage(e.call, e.result);
          break;
        }
        case 'approval-request': {
          // Terminal approval rework (spec §5): route terminal tool requests to
          // the four-button banner; non-terminal tools keep the existing banner.
          if (e.request.terminalInfo) {
            this._showTerminalApproval(e.request);
          } else {
            this._showApproval(e.request);
          }
          break;
        }
        case 'approval-resolved': {
          // Hide whichever banner was showing.
          this._hideApproval();
          this._hideTerminalApproval();
          break;
        }
        case 'task-done': {
          // Fix 4: capture the speaker BEFORE finalizing — _finalizeStream()
          // clears currentAssistantEl, and the TTS flush needs to know whose
          // voice this bubble belongs to.
          const ttsSpeaker = this.currentAssistantEl?.querySelector('.msg-agent-name')?.textContent || null;
          this._setBusy(false);
          this._hideChip(this.memoryChipEl, 'memory');
          this._finalizeStream(ttsSpeaker);
          // TTS: a task that ended without completing (error/stopped/max-steps)
          // must not have its half-generated text read aloud.
          if (e.reason !== 'done') window.__ttsStopChat?.(this.chatId);
          this._closeThinkingSegment();
          // Attribute failure bubbles to the current speaker (group chats);
          // fall back to the main agent's name when no speaker is tracked
          // (single-agent chats).
          const speaker = this.currentSpeaker || MAIN_AGENT_POOL_NAME;
          if (e.reason === 'error') {
            // Item 25 (D13 + timer side): error text can echo a task id
            // ("Task \"t-…\" not found") or a timer id ("No timer with id …").
            this._addAssistantMessage(stripIdRefs(`⚠️ Error: ${e.error ?? 'unknown'}`), undefined, speaker);
          } else if (e.reason === 'stopped') {
            this._addAssistantMessage('⏹ Stopped.', undefined, speaker);
          } else if (e.reason === 'max-steps') {
            this._addAssistantMessage('⚠️ Reached the maximum number of steps.', undefined, speaker);
          } else if (e.reason === 'waiting-approval') {
            // Terminal approval rework (spec §6): the task ended because it is
            // waiting for an approval decision (deferred to the pending queue).
            this._addAssistantMessage('⏳ Task ended waiting for approval.', undefined, speaker);
          }
          break;
        }
        case 'queue-updated': {
          this.queuedMessages = e.queued || [];
          this._updateQueueIndicator();
          this._renderQueueList();
          break;
        }
        case 'context-usage': {
          this._updateContextMeter(e.used, e.max);
          break;
        }
        case 'context-action': {
          const verb =
            e.action === 'evicted-images' ? 'evicted images' :
            e.action === 'summarized' ? 'summarized old turns' :
            e.action === 'truncated' ? 'truncated old messages' :
            e.action === 'cascade' ? 'applied context cascade' : e.action;
          this.statusBar.classList.remove('hidden');
          this._setLabel(`Context: ${verb} to save space (~${fmtTokens(e.freed)} tokens)`);
          clearTimeout(this.contextNoticeTimer);
          this.contextNoticeTimer = setTimeout(() => {
            if (!this.agentBusy) this.statusBar.classList.add('hidden');
          }, 5000);
          break;
        }
        case 'memory-access': {
          // Item 36: label the chip with the memory SCOPE (global / agent).
          const scope = e.scope ? ` · ${e.scope}` : '';
          this._showChip(this.memoryChipEl, 'memory', `🧠 memory${scope}`);
          break;
        }
        case 'context-notification': {
          this._showChip(this.contextChipEl, 'context', `📦 ${e.action}: ${e.name ?? ''}`);
          break;
        }
        case 'chat-rotated': {
          // The agent's start_new_chat tool rotated THIS runtime to a fresh
          // chat (main re-keyed the runtime). renderer.js handles the tab swap
          // via callbacks.onRotated — this view is about to be disposed.
          if (this.callbacks.onRotated) this.callbacks.onRotated(this.chatId, e.chatId, e.reason);
          return;
        }
        case 'agent-turn': {
          // Group-chat turn trace (start/pass/post).
          if (e.kind === 'start') {
            this.currentSpeaker = e.agentName;
            this._setSpeakingChip(e.agentName);
          } else if (e.kind === 'pass') {
            this._addPassNotice(e.agentName);
            this.currentSpeaker = null;
            this._setSpeakingChip(null);
          } else if (e.kind === 'post') {
            this.currentSpeaker = null;
            this._setSpeakingChip(null);
          }
          break;
        }
        case 'group-floor': {
          this._setFloorChip(e.holder);
          break;
        }
        case 'timer-fired': {
          const label = e.missed ? `⏰ ${e.name} (missed — firing now)` : `⏰ ${e.name}`;
          this._showChip(this.agentChipEl, 'agent', label);
          // Item 13: the chat notice is the user-facing fire message — local
          // time + linked task title (never ids). The OS notification + chime
          // are played by the main process.
          const when = new Date().toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
          let notice = `⏰ Timer "${e.name}" fired at ${when}`;
          if (e.message) notice += `: ${e.message}`;
          if (e.taskTitle) {
            notice += e.markedDone ? ` — task "${e.taskTitle}" marked done` : ` (task: ${e.taskTitle})`;
          }
          this._addSystemNotice(notice);
          break;
        }
        case 'subagent-perm-request': {
          // D8 (item 38): a subagent's gated tool call awaits the MAIN agent's
          // decision — the user is NOT prompted. Live system notice (the main
          // process also persists one in the chat history).
          const r = e.request || {};
          this._addSystemNotice(
            `🔐 Subagent "${r.subagentName ?? 'subagent'}" requests permission to run ${r.toolName ?? 'a tool'}. Waiting for the main agent's decision.`
          );
          break;
        }
        case 'subagent-perm-decision': {
          const verb = e.decision === 'allow' ? 'approved' : 'denied';
          this._addSystemNotice(`🔐 ${e.byAgent ?? 'the main agent'} ${verb} the subagent's permission request.`);
          break;
        }
        case 'chat-attachments-updated': {
          // Item 34: the chat's attachment list changed (file_read etc.) — the
          // @ menu picks it up immediately via meta.attachments.
          if (Array.isArray(e.attachments)) this.meta = { ...(this.meta || {}), attachments: e.attachments };
          if (this.atMenuOpen) this._atMenuUpdate();
          break;
        }
        case 'character-changed': {
          // ST-style rework: THIS chat's main character was switched (from any
          // view, the tool, or a rename). Update the selector label + title.
          this.meta = { ...(this.meta || {}), characterId: e.name };
          if (this.btnCharSelect) this.btnCharSelect.textContent = `🎭 ${e.name}`;
          if (activeChatView() === this) document.title = `Assistant — ${e.name}`;
          break;
        }
        case 'group-updated': {
          // ST-style rework: membership/group settings changed on disk (a
          // rename rewrote the participants, a member was added/removed…).
          // Re-fetch this chat's meta so the bar + group controls stay in sync.
          window.assistant.chatGet(this.chatId).then((p) => {
            if (p?.chat && this.meta) {
              this.meta = p.chat;
              this._updateCharBar();
              this._updateGroupBarVisibility();
            }
          }).catch(() => {});
          break;
        }
        default:
          break; // not chat-scoped — the router keeps global events in renderer.js
      }
    }

    // -------------------------------------------------------- message bubbles
    /** Append a user bubble (attachment thumbnails above the text). */
    _addUserMessage(text, attachments) {
      const el = document.createElement('div');
      el.className = 'msg user';
      const content = document.createElement('div');
      content.className = 'msg-content';
      if (attachments && attachments.length) {
        const strip = document.createElement('div');
        strip.className = 'msg-attachments';
        for (const att of attachments) {
          const thumb = document.createElement('div');
          thumb.className = 'msg-attachment';
          if (att.previewUrl) {
            const img = document.createElement('img');
            img.className = 'msg-attachment-thumb';
            img.src = att.previewUrl;
            img.alt = att.name;
            img.title = att.name;
            img.addEventListener('click', () => openLightbox(att.previewUrl));
            thumb.appendChild(img);
          } else {
            const icon = document.createElement('span');
            icon.className = 'msg-attachment-icon';
            icon.textContent = '📄';
            thumb.appendChild(icon);
          }
          const label = document.createElement('span');
          label.className = 'msg-attachment-name';
          label.textContent = att.name;
          label.title = att.path ? att.path : att.name;
          thumb.appendChild(label);
          strip.appendChild(thumb);
        }
        content.appendChild(strip);
      }
      const body = document.createElement('div');
      body.className = 'msg-body';
      content.appendChild(body);
      appendMeta(content, Date.now());
      el.appendChild(makeAvatarEl('user'));
      el.appendChild(content);
      this.messagesEl.appendChild(el);
      this._autoScroll();
      renderMarkdownInto(body, text);
      attachMsgControls(el);
      return el;
    }

    /**
     * Append an assistant bubble. Item 4: the avatar + agent name line is
     * ALWAYS rendered (1-on-1 included) — `agentName` defaults to the main
     * agent's display name when not given.
     */
    _addAssistantMessage(text, attachments, agentName) {
      const name = agentName || MAIN_AGENT_POOL_NAME;
      const el = document.createElement('div');
      el.className = 'msg assistant';
      el.appendChild(agentAvatarEl(name));
      const content = document.createElement('div');
      content.className = 'msg-content';
      const nameEl = document.createElement('div');
      nameEl.className = 'msg-agent-name';
      nameEl.textContent = name;
      content.appendChild(nameEl);
      const body = document.createElement('div');
      body.className = 'msg-body';
      content.appendChild(body);
      appendMeta(content, Date.now());
      el.appendChild(content);
      this.messagesEl.appendChild(el);
      this._autoScroll();
      if (text) renderMarkdownInto(body, text);
      attachMsgControls(el);
      return el;
    }

    /** A dim/italic system notice (name: 'system'). */
    _addSystemNotice(text, msgId) {
      const el = document.createElement('div');
      el.className = 'msg system-notice';
      if (msgId) el.dataset.msgId = msgId;
      const content = document.createElement('div');
      content.className = 'msg-content';
      const body = document.createElement('div');
      body.className = 'msg-body';
      body.textContent = text;
      content.appendChild(body);
      el.appendChild(content);
      this.messagesEl.appendChild(el);
      this._autoScroll();
      attachMsgControls(el);
      return el;
    }

    /**
     * Item 7 (passing.png): the floor pass is TRANSPARENT to the chat window —
     * no bubble, avatar, or name line. The only visual cue is a small dim meta
     * line ("· researcher passed"), like a system timestamp row.
     */
    _addPassNotice(agentName) {
      const el = document.createElement('div');
      el.className = 'pass-notice';
      el.textContent = `· ${agentName} passed`;
      this.messagesEl.appendChild(el);
      this._autoScroll();
      return el;
    }

    // ------------------------------------------------------------- streaming
    /** Throttled re-render of the streaming assistant bubble (~100ms). */
    _scheduleStreamRender() {
      if (this.streamRenderTimer) return;
      this.streamRenderTimer = setTimeout(() => {
        this.streamRenderTimer = null;
        if (this.currentAssistantBody) {
          // Item 25 (D13 + timer side): internal ids never reach the user.
          renderMarkdownInto(this.currentAssistantBody, stripIdRefs(this.currentAssistantRaw));
          this._autoScroll();
        }
      }, 100);
    }

    /** Final render of the streaming bubble, then reset the streaming state.
     *  Fix 4: `speaker` is the bubble's speaker name for TTS voice resolution
     *  (read from the bubble itself when not passed). */
    _finalizeStream(speaker) {
      if (this.streamRenderTimer) {
        clearTimeout(this.streamRenderTimer);
        this.streamRenderTimer = null;
      }
      const el = this.currentAssistantEl;
      const body = this.currentAssistantBody;
      const raw = this.currentAssistantRaw;
      this.currentAssistantEl = null;
      this.currentAssistantBody = null;
      this.currentAssistantRaw = '';
      if (!body) return;
      // Item 7 (passing.png): a [PASS] turn is NOT a message — remove the
      // bubble entirely. The small centered "· name passed" line (added on
      // agent-turn 'pass') is the only visual trace, and renderer.js's TTS
      // hooks never speak pass text.
      if (isPassMarkerText(raw)) {
        el.remove();
        window.__ttsOnStreamEnd?.(this.chatId, null, raw, speaker || el.querySelector('.msg-agent-name')?.textContent || null);
        return;
      }
      // Item 25 (D13 + timer side): internal ids never reach the user.
      renderMarkdownInto(body, stripIdRefs(raw));
      // TTS: flush any remaining streamed text to this chat's speech queue and
      // settle a manual re-read 🔊 button on the finalized bubble.
      window.__ttsOnStreamEnd?.(this.chatId, el, raw, speaker || el.querySelector('.msg-agent-name')?.textContent || null);
    }

    // --------------------------------------------------------------- thinking
    /**
     * A thinking delta for THIS chat (item 20). In bubble mode a collapsible
     * "<agent> is thinking…" bubble sits above the text that follows. The
     * global Thinking window panel (when in 'window' mode) shows the ACTIVE
     * view's stream via callbacks.onThinkingState.
     */
    _appendThinkingDelta(text, agentName) {
      this.thinkingTaskText += text;
      this.thinkingSegmentText += text;
      this.thinkingStreaming = true;
      if (thinkingDisplayMode === 'bubble') {
        this._ensureThinkingBubble(agentName);
        if (this.thinkingBubbleEl) this.thinkingBubbleEl.classList.add('streaming');
      }
      this._scheduleThinkingRender();
    }

    /** Create (if needed) the current segment's thinking bubble. Label = "<Agent> is thinking…". */
    _ensureThinkingBubble(agentName) {
      if (this.thinkingBubbleEl) return;
      const el = document.createElement('div');
      el.className = 'thinking-bubble';
      el._thinkingText = this.thinkingSegmentText;
      const header = document.createElement('div');
      header.className = 'thinking-bubble-header';
      const label = document.createElement('span');
      label.className = 'thinking-bubble-label';
      label.textContent = `${agentName || MAIN_AGENT_POOL_NAME} is thinking…`;
      const caret = document.createElement('span');
      caret.className = 'thinking-bubble-caret';
      caret.textContent = '▸';
      header.appendChild(label);
      header.appendChild(caret);
      const body = document.createElement('div');
      body.className = 'thinking-bubble-body';
      body.textContent = this.thinkingSegmentText;
      el.appendChild(header);
      el.appendChild(body);
      header.addEventListener('click', () => {
        el.classList.toggle('expanded');
        caret.textContent = el.classList.contains('expanded') ? '▾' : '▸';
        if (el.classList.contains('expanded')) {
          // Item 25 (D13 + timer side): the expanded thinking text is shown to
          // the user — strip any internal task/timer ids the model emitted.
          body.textContent = stripIdRefs(el._thinkingText);
          // Item 24: reveal the WHOLE expanded bubble — inner body to its own
          // bottom, then scroll the chat down enough that the bubble's bottom
          // is in view. Pin both levels so growth follows (item 24) — but only
          // for the outer view if it was already pinned (don't re-pin a user
          // who scrolled up; item 14).
          body.scrollTop = body.scrollHeight;
          const wasPinned = this.pinnedToBottom;
          this._revealThinkingBubble();
          if (wasPinned) {
            this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
            this._lastScrollTop = this.messagesEl.scrollTop;
            this._updateScrollButton();
          }
        }
      });
      this.messagesEl.appendChild(el);
      this.thinkingBubbleEl = el;
      this.thinkingBubbleBody = body;
      this._autoScroll();
    }

    _scheduleThinkingRender() {
      if (this.thinkingRenderTimer) return;
      this.thinkingRenderTimer = setTimeout(() => {
        this.thinkingRenderTimer = null;
        this._renderThinking();
      }, 100);
    }

    _renderThinking() {
      if (this.thinkingBubbleEl) {
        this.thinkingBubbleEl._thinkingText = this.thinkingSegmentText;
        if (this.thinkingBubbleEl.classList.contains('expanded') && this.thinkingBubbleBody) {
          const body = this.thinkingBubbleBody;
          // Item 25 (D13 + timer side): strip any internal task/timer ids before
          // the text reaches the user.
          body.textContent = stripIdRefs(this.thinkingSegmentText);
          // Follow-the-stream: re-assert the inner bottom on every update while
          // the user is within THINKING_NEAR_BOTTOM_PX of it (programmatic
          // scrolls are idempotent, so a user who scrolled up — outside the
          // band — is left alone until they return to the bottom).
          if (body.scrollHeight - body.scrollTop - body.clientHeight <= THINKING_NEAR_BOTTOM_PX) {
            body.scrollTop = body.scrollHeight;
          }
          this._followThinkingGrowth();
        }
      }
      // Feed the global Thinking window panel with THIS view's state (the panel
      // shows the active chat's stream; renderer.js tracks which view is active).
      if (this.callbacks.onThinkingState) {
        this.callbacks.onThinkingState(this.chatId, this.thinkingTaskText, this.thinkingStreaming);
      }
    }

    /** The segment is done — stop the pulse, detach (the bubble stays collapsed). */
    _closeThinkingSegment() {
      if (!this.thinkingStreaming && !this.thinkingBubbleEl) return;
      this.thinkingStreaming = false;
      if (this.thinkingBubbleEl) {
        this.thinkingBubbleEl.classList.remove('streaming');
        this.thinkingBubbleEl._thinkingText = this.thinkingSegmentText;
        if (this.thinkingBubbleEl.classList.contains('expanded') && this.thinkingBubbleBody) {
          // Item 25 (D13 + timer side): strip ids before the final render.
          this.thinkingBubbleBody.textContent = stripIdRefs(this.thinkingSegmentText);
        }
        this.thinkingBubbleEl = null;
        this.thinkingBubbleBody = null;
      }
      this.thinkingSegmentText = '';
      if (this.callbacks.onThinkingState) {
        // The segment is done, but the whole task's thinking stays in the panel.
        this.callbacks.onThinkingState(this.chatId, this.thinkingTaskText, false);
      }
    }

    /** Clear all thinking state (task-start). */
    _clearThinking() {
      this.thinkingTaskText = '';
      this.thinkingSegmentText = '';
      this.thinkingStreaming = false;
      this.thinkingBubbleEl = null;
      this.thinkingBubbleBody = null;
      if (this.thinkingRenderTimer) {
        clearTimeout(this.thinkingRenderTimer);
        this.thinkingRenderTimer = null;
      }
      if (this.callbacks.onThinkingState) {
        this.callbacks.onThinkingState(this.chatId, '', false);
      }
    }

    // ----------------------------------------------------------------- tools
    _startToolEntry(call) {
      const el = document.createElement('div');
      el.className = 'msg tool running';
      let args = {};
      try { args = call.function.arguments ? JSON.parse(call.function.arguments) : {}; } catch { /* {} */ }
      const status = document.createElement('span');
      status.className = 'tool-status';
      status.textContent = `🔧 ${toolStatusLabel(call.function.name, args)}`;
      el.appendChild(status);
      const name = document.createElement('span');
      name.className = 'tool-subtitle';
      name.textContent = call.function.name;
      el.appendChild(name);
      const argsSummary = summarizeToolArgs(call.function.arguments);
      if (argsSummary) {
        const a = document.createElement('span');
        a.className = 'tool-args';
        a.textContent = ` — ${argsSummary}`;
        el.appendChild(a);
      }
      appendMeta(el, Date.now());
      this.messagesEl.appendChild(el);
      this.runningTools.set(call.id, el);
      this._autoScroll();
      return el;
    }

    _addToolMessage(call, result) {
      const running = this.runningTools.get(call.id);
      if (running) {
        this.runningTools.delete(call.id);
        running.classList.remove('running');
        if (result.isError) running.classList.add('error');
        appendToolResult(running, result);
        this._autoScroll();
        return;
      }
      // Fallback: no matching tool-start (started before the view existed).
      const el = document.createElement('div');
      el.className = `msg tool${result.isError ? ' error' : ''}`;
      const name = document.createElement('span');
      name.className = 'tool-name';
      name.textContent = `🔧 ${call.function.name}`;
      el.appendChild(name);
      appendToolResult(el, result);
      appendMeta(el, Date.now());
      this.messagesEl.appendChild(el);
      this._autoScroll();
    }
    // --------------------------------------------------------------- approvals
    _showApproval(request) {
      const req = request && request.kind
        ? request
        : { id: request?.id, kind: 'tool', call: request?.call ?? request, summary: '', agentId: 'main' };
      this.pendingApprovalId = req.id;
      const kindLabel = PERMISSION_KIND_LABELS[req.kind] ?? `Permission (${req.kind})`;
      let text;
      if (req.kind === 'tool' && req.call) {
        // Item 25 (D13 + timer side): gated-tool args can carry internal ids
        // (agent_spawn's task_id, …) — strip both id families from the banner.
        text = `Approve: ${req.call.function.name} ${stripIds(req.call.function.arguments)}`;
      } else {
        text = `${kindLabel}: ${req.summary || '(no summary)'}`;
      }
      if (req.agentId && req.agentId !== 'main') text = `[${req.agentId}] ${text}`;
      this.bannerText.textContent = text;
      // Item 3 (D11): agent creation has no "always" option — each new agent is
      // approved individually, so the Always button is hidden for that kind.
      if (this.btnAuto) this.btnAuto.classList.toggle('hidden', req.kind === 'new-agent');
      this._startApprovalCountdown(req.waitSeconds); // D9 (item 27)
      this.banner.classList.remove('hidden');
    }

    _hideApproval() {
      this.pendingApprovalId = null;
      this._stopApprovalCountdown(); // D9 (item 27)
      this.banner.classList.add('hidden');
    }

    _respondApproval(decision) {
      if (this.pendingApprovalId) {
        window.assistant.respondApproval(this.pendingApprovalId, decision);
      }
      this._hideApproval();
    }
    // --- Terminal approval rework (spec §5): four-button banner for terminal tools ---

    /**
     * Show the four-button terminal approval banner. `request` is a PermissionRequest
     * with terminalInfo populated. Renders:
     *  - The FULL command at the top
     *  - Each segment with: the command text, always-prompt flag, and editable
     *    proposed rule with a checkbox (for Always/Never)
     *  - Four buttons: Allow (run once), Deny (refuse once), Always (save checked rules + run),
     *    Never (save checked rules + reason + refuse)
     *  - Optional reason input (shown when Never is clicked)
     */
    _showTerminalApproval(request) {
      const info = request.terminalInfo;
      if (!info) {
        // Fallback to the old banner if terminalInfo is missing (should not happen).
        this._showApproval(request);
        return;
      }

      this.pendingApprovalId = request.id;
      this.terminalRequestInfo = info; // store for later use when responding

      // Show the full command.
      this.terminalCommand.textContent = info.command;

      // Render each segment with its proposed rule + checkbox.
      this.terminalSegments.innerHTML = '';
      for (let i = 0; i < info.segments.length; i++) {
        const segmentText = info.segments[i];
        const proposedRule = info.proposedRules[i] || [];
        const alwaysPrompt = info.alwaysPrompt[i] || false;
        const unparseable = info.unparseable;

        const segEl = document.createElement('div');
        segEl.className = 'terminal-approval-segment';

        // Segment text.
        const segTextEl = document.createElement('div');
        segTextEl.className = 'terminal-approval-segment-text';
        segTextEl.textContent = segmentText;
        segEl.appendChild(segTextEl);

        // Always-prompt warning (spec §4: these segments cannot save an Always rule).
        if (alwaysPrompt || unparseable) {
          const warnEl = document.createElement('div');
          warnEl.className = 'terminal-approval-always-prompt';
          warnEl.textContent = unparseable
            ? '⚠️ Command could not be parsed — must always ask'
            : '⚠️ Must always ask (output redirection, env vars, wrappers, etc.)';
          segEl.appendChild(warnEl);
        }

        // Editable proposed rule with checkbox (for Always/Never).
        if (proposedRule.length > 0) {
          const ruleRow = document.createElement('div');
          ruleRow.className = 'terminal-approval-rule-row';

          const checkbox = document.createElement('input');
          checkbox.type = 'checkbox';
          checkbox.className = 'terminal-approval-rule-checkbox';
          checkbox.dataset.segmentIndex = i.toString();
          checkbox.checked = true; // default: all checked
          ruleRow.appendChild(checkbox);

          const ruleLabel = document.createElement('label');
          ruleLabel.className = 'terminal-approval-rule-label';
          ruleLabel.textContent = 'Rule: ';
          ruleRow.appendChild(ruleLabel);

          const ruleInput = document.createElement('input');
          ruleInput.type = 'text';
          ruleInput.className = 'terminal-approval-rule-input';
          ruleInput.value = proposedRule.join(' ');
          ruleInput.readOnly = alwaysPrompt; // cannot edit always-prompt rules
          ruleRow.appendChild(ruleInput);

          segEl.appendChild(ruleRow);
        }

        this.terminalSegments.appendChild(segEl);
      }

      // Hide the reason input initially (shown when Never is clicked).
      this.terminalReasonSection.classList.add('hidden');
      this.terminalNeverReason.value = '';

      // Start the countdown (same as the non-terminal banner).
      this._startTerminalCountdown(request.waitSeconds);

      // Show the banner.
      this.terminalBanner.classList.remove('hidden');
      this.banner.classList.add('hidden'); // hide the old banner if it was showing
    }

    _hideTerminalApproval() {
      this.pendingApprovalId = null;
      this.terminalRequestInfo = null;
      this._stopTerminalCountdown();
      this.terminalBanner.classList.add('hidden');
    }

    _respondTerminalApproval(decision) {
      if (!this.pendingApprovalId || !this.terminalRequestInfo) return;

      // Collect checked rule indices (for Always/Never).
      const checkboxes = this.terminalSegments.querySelectorAll('.terminal-approval-rule-checkbox:checked');
      const ruleIndices = Array.from(checkboxes).map((cb) => parseInt(cb.dataset.segmentIndex, 10));

      // For Never, include the optional reason.
      const payload = { ruleIndices };
      if (decision === 'never') {
        const reason = this.terminalNeverReason.value.trim();
        if (reason) payload.reason = reason;
      }

      window.assistant.respondApproval(this.pendingApprovalId, decision, payload);
      this._hideTerminalApproval();
    }

    // --- Terminal approval countdown (mirrors the non-terminal banner) ---

    _startTerminalCountdown(waitSeconds) {
      this._stopTerminalCountdown();
      const finite = typeof waitSeconds === 'number' && Number.isFinite(waitSeconds) && waitSeconds > 0;
      this.countdownTotalMs = finite ? Math.floor(waitSeconds) * 1000 : 0;
      this.pausedMs = 0;
      this.countdownPaused = false;
      if (this.countdownTotalMs <= 0) {
        this.terminalCountdown.classList.add('hidden');
        this.terminalCountdown.textContent = '';
        return;
      }
      this.countdownStartedAt = Date.now();
      this._renderTerminalCountdown();
      this.terminalCountdown.classList.remove('hidden');
      if (this.countdownTimerInterval) clearInterval(this.countdownTimerInterval);
      this.countdownTimerInterval = setInterval(() => {
        if (!this.pendingApprovalId) return this._stopTerminalCountdown();
        if (this._countdownRemainingMs() <= 0) {
          const id = this.pendingApprovalId;
          window.assistant.respondApproval(id, 'deny');
          this._hideTerminalApproval();
          return;
        }
        this._renderTerminalCountdown();
      }, 250);
    }

    _stopTerminalCountdown() {
      if (this.countdownTimerInterval) {
        clearInterval(this.countdownTimerInterval);
        this.countdownTimerInterval = null;
      }
      if (this.terminalBanner) this.terminalBanner.classList.remove('countdown-paused');
      this.countdownTotalMs = 0;
      this.countdownStartedAt = 0;
      this.pausedMs = 0;
      this.countdownPaused = false;
      if (this.terminalCountdown) {
        this.terminalCountdown.classList.add('hidden');
        this.terminalCountdown.textContent = '';
      }
    }

    _renderTerminalCountdown() {
      if (!this.terminalCountdown || this.countdownTotalMs <= 0) return;
      const ms = this._countdownRemainingMs();
      const s = Math.ceil(ms / 1000);
      const mm = String(Math.floor(s / 60)).padStart(2, '0');
      const ss = String(s % 60).padStart(2, '0');
      this.terminalCountdown.textContent = `auto-deny in ${mm}:${ss}`;
    }

    _pauseTerminalCountdown() {
      if (!this.pendingApprovalId || this.countdownPaused) return;
      if (this.countdownTotalMs > 0 && this.countdownStartedAt) {
        this.pausedMs += Date.now() - this.countdownStartedAt;
        this.countdownStartedAt = 0;
      }
      this.countdownPaused = true;
      if (this.terminalBanner) this.terminalBanner.classList.add('countdown-paused');
      this._renderTerminalCountdown();
      window.assistant.approvalPause?.(this.pendingApprovalId);
    }

    _resumeTerminalCountdown() {
      if (!this.pendingApprovalId || !this.countdownPaused) return;
      this.countdownPaused = false;
      if (this.terminalBanner) this.terminalBanner.classList.remove('countdown-paused');
      if (this.countdownTotalMs > 0) {
        if (this._countdownRemainingMs() <= 0) {
          const id = this.pendingApprovalId;
          window.assistant.respondApproval(id, 'deny');
          this._hideTerminalApproval();
          return;
        }
        this.countdownStartedAt = Date.now();
      }
      window.assistant.approvalResume?.(this.pendingApprovalId);
    }


    // --- D9 (item 27): approval countdown ------------------------------------
    // The PermissionGate's main-side timer is the authoritative one: on expiry
    // it auto-denies and emits approval-resolved, which clears this banner.
    // This renderer side only MIRRORS the remaining time as "auto-deny in
    // mm:ss". `waitSeconds` arrives pre-resolved (global default clamped, -1 =
    // indefinite). Hover pauses BOTH sides: the local display banks the paused
    // duration and the gate's timer is paused via approvalPause/approvalResume,
    // so neither can drift from the other.

    /** Remaining ms for the current request (0 when none / resolved). */
    _countdownRemainingMs() {
      if (!this.pendingApprovalId || this.countdownTotalMs <= 0) return 0;
      const elapsed = this.pausedMs + (this.countdownStartedAt ? Date.now() - this.countdownStartedAt : 0);
      return Math.max(0, this.countdownTotalMs - elapsed);
    }

    _startApprovalCountdown(waitSeconds) {
      this._stopApprovalCountdown();
      // waitSeconds: the gate's resolved effective wait. -1 (or missing on a
      // very old main) = indefinite → no countdown element at all.
      const finite = typeof waitSeconds === 'number' && Number.isFinite(waitSeconds) && waitSeconds > 0;
      this.countdownTotalMs = finite ? Math.floor(waitSeconds) * 1000 : 0;
      this.pausedMs = 0;
      this.countdownPaused = false;
      if (this.countdownTotalMs <= 0) {
        this.bannerCountdown.classList.add('hidden');
        this.bannerCountdown.textContent = '';
        return;
      }
      this.countdownStartedAt = Date.now();
      this._renderApprovalCountdown();
      this.bannerCountdown.classList.remove('hidden');
      if (this.countdownTimerInterval) clearInterval(this.countdownTimerInterval);
      this.countdownTimerInterval = setInterval(() => {
        if (!this.pendingApprovalId) return this._stopApprovalCountdown();
        // When the local mirror hits zero, do NOT wait for main's expiry event:
        // resolve it now through the SAME deny path a user click uses. Main
        // clears its own timer on respond() (no-op if it already expired).
        if (this._countdownRemainingMs() <= 0) {
          const id = this.pendingApprovalId;
          window.assistant.respondApproval(id, 'deny');
          this._hideApproval();
          return;
        }
        this._renderApprovalCountdown();
      }, 250);
    }

    _stopApprovalCountdown() {
      if (this.countdownTimerInterval) {
        clearInterval(this.countdownTimerInterval);
        this.countdownTimerInterval = null;
      }
      if (this.banner) this.banner.classList.remove('countdown-paused');
      this.countdownTotalMs = 0;
      this.countdownStartedAt = 0;
      this.pausedMs = 0;
      this.countdownPaused = false;
      if (this.bannerCountdown) {
        this.bannerCountdown.classList.add('hidden');
        this.bannerCountdown.textContent = '';
      }
    }

    _renderApprovalCountdown() {
      if (!this.bannerCountdown || this.countdownTotalMs <= 0) return;
      const ms = this._countdownRemainingMs();
      const s = Math.ceil(ms / 1000);
      const mm = String(Math.floor(s / 60)).padStart(2, '0');
      const ss = String(s % 60).padStart(2, '0');
      this.bannerCountdown.textContent = `auto-deny in ${mm}:${ss}`;
    }

    /** D9 (item 27): banner hovered — freeze the countdown on both sides. */
    _pauseCountdown() {
      if (!this.pendingApprovalId || this.countdownPaused) return;
      if (this.countdownTotalMs > 0 && this.countdownStartedAt) {
        this.pausedMs += Date.now() - this.countdownStartedAt;
        this.countdownStartedAt = 0;
      }
      this.countdownPaused = true;
      if (this.banner) this.banner.classList.add('countdown-paused');
      this._renderApprovalCountdown(); // hold the frozen value on screen
      window.assistant.approvalPause?.(this.pendingApprovalId);
    }

    /** D9 (item 27): hover left — resume from where it froze (no drift). */
    _resumeCountdown() {
      if (!this.pendingApprovalId || !this.countdownPaused) return;
      this.countdownPaused = false;
      if (this.banner) this.banner.classList.remove('countdown-paused');
      if (this.countdownTotalMs > 0) {
        if (this._countdownRemainingMs() <= 0) {
          // All the time was used up while paused — deny now (same path).
          const id = this.pendingApprovalId;
          window.assistant.respondApproval(id, 'deny');
          this._hideApproval();
          return;
        }
        this.countdownStartedAt = Date.now();
      }
      window.assistant.approvalResume?.(this.pendingApprovalId);
    }

    // ------------------------------------------------------------- busy / queue
    _setBusy(on) {
      this.agentBusy = on;
      this.statusBar.classList.toggle('hidden', !on);
      if (on) this._startBusyTimer();
      else {
        this._stopBusyTimer();
        this._hideBusyPrompt();
      }
    }

    _setLabel(text) {
      this.statusText.textContent = text;
    }

    _startBusyTimer() {
      this.busyStartedAt = Date.now();
      this.statusTimer.classList.remove('hidden');
      this.statusTimer.textContent = '0s';
      if (this.busyTimerInterval) clearInterval(this.busyTimerInterval);
      this.busyTimerInterval = setInterval(() => {
        if (this.busyStartedAt == null) return;
        this.statusTimer.textContent = formatElapsed(Date.now() - this.busyStartedAt);
      }, 1000);
    }

    _stopBusyTimer() {
      if (this.busyTimerInterval) {
        clearInterval(this.busyTimerInterval);
        this.busyTimerInterval = null;
      }
      this.busyStartedAt = null;
      this.statusTimer.classList.add('hidden');
      this.statusTimer.textContent = '';
    }

    _showBusyPrompt(text) {
      this.busyPromptText = text;
      this.busyPromptMsg.textContent = text;
      this.busyPrompt.classList.remove('hidden');
    }

    _hideBusyPrompt() {
      this.busyPromptText = null;
      this.busyPrompt.classList.add('hidden');
    }

    _updateQueueIndicator() {
      const n = this.queuedMessages.length;
      this.queueIndicator.classList.toggle('hidden', n === 0);
      this.queueIndicator.textContent = `${n} queued`;
    }

    _renderQueueList() {
      this.queueList.innerHTML = '';
      for (const m of this.queuedMessages) {
        const row = document.createElement('div');
        row.className = 'queue-row';
        const label = document.createElement('span');
        label.className = 'queue-text';
        label.textContent = m.text;
        const cancel = document.createElement('button');
        cancel.className = 'queue-cancel';
        cancel.textContent = '✕';
        cancel.title = 'Cancel queued message';
        cancel.addEventListener('click', () => {
          if (this.pendingUserBubbles > 0) this.pendingUserBubbles -= 1;
          window.assistant.cancelQueued(m.id, this.chatId);
        });
        row.appendChild(label);
        row.appendChild(cancel);
        this.queueList.appendChild(row);
      }
    }

    // ------------------------------------------------------------------- chips
    /** Flash a transient chip in the status bar (memory / context / agent). */
    _showChip(el, key, text) {
      if (!el) return;
      el.textContent = text;
      el.classList.remove('hidden');
      const t = this.chipTimers.get(key);
      if (t) clearTimeout(t);
      this.chipTimers.set(key, setTimeout(() => {
        el.classList.add('hidden');
        this.chipTimers.delete(key);
      }, 4000));
    }

    _hideChip(el, key) {
      const t = this.chipTimers.get(key);
      if (t) {
        clearTimeout(t);
        this.chipTimers.delete(key);
      }
      if (el) el.classList.add('hidden');
    }

    // ------------------------------------------------------------- context meter
    _updateContextMeter(used, max) {
      this.lastContextUsage = { used, max }; // Item 16 (D3): feeds the /context command
      const frac = max > 0 ? used / max : 0;
      const pct = Math.min(100, Math.round(frac * 100));
      const cls = frac > 0.9 ? 'red' : frac >= 0.7 ? 'yellow' : 'green';
      const label = fmtTokens(used) + ' / ' + fmtTokens(max);
      if (this.contextMeterEl) {
        this.contextMeterEl.classList.remove('hidden');
        this.contextMeterFill.style.width = pct + '%';
        this.contextMeterFill.className = 'context-meter-fill ' + cls;
        // Item 23: the right-edge vertical gauge fills bottom-to-top with the
        // same percentage (reuses the green/yellow/red color classes).
        if (this.contextMeterGaugeFill) {
          this.contextMeterGaugeFill.style.height = pct + '%';
          this.contextMeterGaugeFill.className = 'context-meter-gauge-fill ' + cls;
        }
        this.contextMeterText.textContent = label;
        this.contextMeterEl.title = `Context: ${pct}% used (${label} tokens)`;
      }
      // Also feed the global Context panel meter (shows the most recent chat).
      if (this.callbacks.onContextUsage) this.callbacks.onContextUsage(used, max);
    }

    // --------------------------------------------------------------- scrolling
    _isNearBottom() {
      return this.messagesEl.scrollHeight - this.messagesEl.scrollTop - this.messagesEl.clientHeight <= NEAR_BOTTOM_PX;
    }

    /**
     * Item 14: DIRECTION-AWARE pin release. The old code recomputed the pin
     * position-only on every scroll event, so a user who scrolled up INTO the
     * near-bottom band (≤60px — exactly where the active thinking bubble sits,
     * as the last element) stayed "pinned" and was yanked back to the bottom
     * by every 100ms render tick. Now: scrolling UP while inside the band
     * releases the pin immediately; only a genuine scroll toward the very
     * bottom re-pins (plus explicit jumps via restore()/the ↓ button).
     */
    _updateScrollButton() {
      const top = this.messagesEl.scrollTop;
      const nearBottom = this._isNearBottom();
      // No scrollable overflow: the content fits in view — nothing to read by
      // scrolling, so stay pinned (avoids a spurious release on fresh/short
      // chats where scrollTop is always 0).
      if (this.messagesEl.scrollHeight - this.messagesEl.clientHeight <= 1) {
        this.pinnedToBottom = true;
        this._lastScrollTop = top;
        this.scrollToBottomBtn.classList.add('hidden');
        return;
      }
      if (!nearBottom) {
        this.pinnedToBottom = false; // scrolled away from the bottom — release
      } else if (top < this._lastScrollTop - 1) {
        // Scrolling UP inside the band (reading the thinking bubble): release.
        this.pinnedToBottom = false;
      } else {
        // At the bottom, or moving toward it from within the band — pinned.
        this.pinnedToBottom = true;
      }
      this._lastScrollTop = top;
      this.scrollToBottomBtn.classList.toggle('hidden', nearBottom);
    }

    _scrollToBottom() {
      this.pinnedToBottom = true;
      this._lastScrollTop = this.messagesEl.scrollHeight;
      this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
      this._updateScrollButton();
    }

    /**
     * Item 24: scroll the chat down just enough that the expanded thinking
     * bubble's bottom is visible (8px breathing room). No-op when it already
     * fits in view. Does NOT change the pin — an explicit expand reveals the
     * bubble even for a user who scrolled up, but does not re-pin them.
     */
    _revealThinkingBubble() {
      const el = this.thinkingBubbleEl;
      if (!el || !el.classList.contains('expanded')) return;
      const rect = el.getBoundingClientRect();
      const wrapRect = this.messagesEl.getBoundingClientRect();
      const overflow = rect.bottom - wrapRect.bottom + 8;
      if (overflow > 0) {
        this.messagesEl.scrollTop += overflow;
        this._lastScrollTop = this.messagesEl.scrollTop;
      }
    }

    /**
     * Item 24: follow the GROWING expanded bubble downward so the newest
     * thinking line stays in view (even before a scrollbar would appear).
     * Position-based (not direction-based): re-asserts while the user is within
     * NEAR_BOTTOM_PX of the bottom, and leaves them alone once they scroll up
     * beyond that band. No-op when the segment is not expanded.
     */
    _followThinkingGrowth() {
      const el = this.thinkingBubbleEl;
      if (!el || !el.classList.contains('expanded')) return;
      const rect = el.getBoundingClientRect();
      const wrapRect = this.messagesEl.getBoundingClientRect();
      const overflow = rect.bottom - wrapRect.bottom + 8;
      if (overflow <= 0) return; // already fully in view — nothing to follow
      if (!this._isNearBottom()) return; // user scrolled up: don't yank them back
      this.messagesEl.scrollTop += overflow;
    }

    _autoScroll() {
      // Follow-the-stream (position-based): scroll to the bottom on every
      // content update while the user is within NEAR_BOTTOM_PX of it; a user
      // who has scrolled up beyond that band is left alone until they return.
      if (!this._isNearBottom()) return;
      requestAnimationFrame(() => {
        if (this._isNearBottom()) {
          this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
        }
        this._updateScrollButton();
      });
    }

    // ------------------------------------------------------------- attachments
    _addPendingAttachments(infos) {
      let changed = false;
      for (const info of infos) {
        if (!info || this.attachments.some((a) => a.id === info.id)) continue;
        this.attachments.push(info);
        changed = true;
      }
      if (changed) this._renderAttachmentChips();
    }

    _onPaste(ev) {
      const items = ev.clipboardData && ev.clipboardData.items;
      if (!items) return;
      const files = [];
      for (const it of items) {
        if (it.kind === 'file') {
          const f = it.getAsFile();
          if (f) files.push(f);
        }
      }
      if (!files.length) return; // plain text — default paste
      ev.preventDefault();
      for (const f of files) {
        (async () => {
          try {
            let payload;
            if (f.type && f.type.startsWith('image/')) {
              const dataUrl = await fileToDataUrl(f);
              payload = { type: 'image', dataUrl, name: f.name || 'pasted-image.png' };
            } else if (f.path) {
              payload = { type: 'file', path: f.path };
            } else if (f.type && f.type.startsWith('image/')) {
              const dataUrl = await fileToDataUrl(f);
              payload = { type: 'image', dataUrl, name: f.name || 'pasted-file' };
            } else {
              return;
            }
            const info = await window.assistant.pasteAttachment(payload);
            this._addPendingAttachments([info]);
          } catch (e) {
            console.warn('[paste] could not attach pasted content:', e);
          }
        })();
      }
    }

    _renderAttachmentChips() {
      this.attachmentChipsEl.innerHTML = '';
      this.attachmentChipsEl.classList.toggle('hidden', this.attachments.length === 0);
      for (const att of this.attachments) {
        const chip = document.createElement('div');
        chip.className = 'attach-chip' + (att.error ? ' error' : '');
        if (att.kind === 'image' && att.previewUrl && !att.error) {
          const img = document.createElement('img');
          img.className = 'attach-thumb';
          img.src = att.previewUrl;
          img.alt = att.name;
          chip.appendChild(img);
        } else {
          const icon = document.createElement('span');
          icon.className = 'attach-icon';
          icon.textContent = '📄';
          chip.appendChild(icon);
        }
        const label = document.createElement('span');
        label.className = 'attach-name';
        label.textContent = att.name;
        label.title = att.error ? att.error : (att.path ? att.path : att.name);
        chip.appendChild(label);
        if (att.error) {
          const err = document.createElement('span');
          err.className = 'attach-error';
          err.textContent = att.error;
          chip.appendChild(err);
        }
        const remove = document.createElement('button');
        remove.className = 'attach-remove';
        remove.textContent = '✕';
        remove.title = 'Remove attachment';
        remove.addEventListener('click', () => {
          this.attachments = this.attachments.filter((a) => a.id !== att.id);
          window.assistant.removeAttachment(att.id);
          this._renderAttachmentChips();
        });
        chip.appendChild(remove);
        this.attachmentChipsEl.appendChild(chip);
      }
    }

    // --------------------------------------------------------------- @-menu
    _attachmentSuggestions() {
      const seen = new Set();
      const out = [];
      const push = (name, p) => {
        if (!name || seen.has(name)) return;
        seen.add(name);
        out.push({ name, path: p });
      };
      for (const a of (this.meta && this.meta.attachments) || []) push(a.name, a.path);
      for (const a of this.attachments) push(a.name, a.path);
      return out;
    }

    _atQueryAtCaret() {
      const text = this.inputEl.value;
      const caret = this.inputEl.selectionStart;
      if (caret == null) return null;
      const before = text.slice(0, caret);
      const at = before.lastIndexOf('@');
      if (at === -1) return null;
      if (at > 0 && !/\s/.test(before[at - 1])) return null; // mid-word @ is not a reference
      const prefix = before.slice(at + 1);
      if (/\s/.test(prefix)) return null;
      return { start: at, prefix };
    }

    _atMenuUpdate() {
      const q = this._atQueryAtCaret();
      if (!q) {
        this._atMenuClose();
        return;
      }
      const needle = q.prefix.toLowerCase();
      this.atMenuItems = this._attachmentSuggestions().filter(
        (s) => s.name.toLowerCase().startsWith(needle)
      );
      this.atMenuSelected = 0;
      if (!this.atMenuItems.length) {
        this._atMenuClose();
        return;
      }
      this.atMenuOpen = true;
      this.atMenuEl.innerHTML = '';
      this.atMenuItems.forEach((s, i) => {
        const item = document.createElement('div');
        item.className = 'at-menu-item' + (i === this.atMenuSelected ? ' selected' : '');
        const icon = document.createElement('span');
        icon.className = 'at-menu-icon';
        icon.textContent = '📎';
        const name = document.createElement('span');
        name.className = 'at-menu-name';
        name.textContent = s.name;
        item.appendChild(icon);
        item.appendChild(name);
        if (s.path) {
          const p = document.createElement('span');
          p.className = 'at-menu-path';
          p.textContent = s.path;
          p.title = s.path;
          item.appendChild(p);
        }
        item.addEventListener('mousedown', (ev) => {
          ev.preventDefault(); // keep the textarea focused for the caret set
          this.atMenuSelected = i;
          this._atMenuSelect();
        });
        this.atMenuEl.appendChild(item);
      });
      this.atMenuEl.classList.remove('hidden');
    }

    _atMenuMove(delta) {
      if (!this.atMenuOpen || !this.atMenuItems.length) return;
      this.atMenuSelected = (this.atMenuSelected + delta + this.atMenuItems.length) % this.atMenuItems.length;
      const items = this.atMenuEl.querySelectorAll('.at-menu-item');
      items.forEach((el, i) => el.classList.toggle('selected', i === this.atMenuSelected));
      const sel = items[this.atMenuSelected];
      if (sel) sel.scrollIntoView({ block: 'nearest' });
    }

    _atMenuSelect() {
      if (!this.atMenuOpen || !this.atMenuItems.length) return;
      const q = this._atQueryAtCaret();
      const s = this.atMenuItems[this.atMenuSelected];
      if (!q || !s) {
        this._atMenuClose();
        return;
      }
      const text = this.inputEl.value;
      const caret = this.inputEl.selectionStart;
      const token = '@' + s.name + ' ';
      this.inputEl.value = text.slice(0, q.start) + token + text.slice(caret);
      const pos = q.start + token.length;
      this.inputEl.selectionStart = this.inputEl.selectionEnd = pos;
      this._atMenuClose();
      this.inputEl.focus();
    }

    _atMenuClose() {
      this.atMenuOpen = false;
      this.atMenuItems = [];
      this.atMenuSelected = 0;
      if (this.atMenuEl) this.atMenuEl.classList.add('hidden');
    }

    _parseAttachmentRefs(text) {
      const names = this._attachmentSuggestions().map((s) => s.name);
      if (!names.length) return [];
      names.sort((a, b) => b.length - a.length); // longest first
      const found = [];
      const seen = new Set();
      for (const name of names) {
        const token = '@' + name;
        let idx = 0;
        while ((idx = text.indexOf(token, idx)) !== -1) {
          const beforeOk = idx === 0 || /\s/.test(text[idx - 1]);
          const after = text[idx + token.length];
          const afterOk = after === undefined || /\s/.test(after);
          if (beforeOk && afterOk && !seen.has(name)) {
            seen.add(name);
            found.push(name);
          }
          idx += token.length;
        }
      }
      return found;
    }

    // ------------------------------------------------------ slash-command menu
    // Item 16 (D3): local UI slash commands. Typing "/" at the start of a line
    // (column 0, or after only whitespace) opens the per-tab menu from the
    // window.SLASH_COMMANDS registry. Same interaction model as the @-menu:
    // ArrowUp/Down highlight, Tab/Enter select + run, Escape dismiss. Selecting
    // a command RUNS IT immediately and clears the "/" trigger text — the text
    // is never sent to the LLM as a message. The @-menu code path above is
    // untouched; the two menus can never be open at once ("/" only triggers at
    // line start, "@" requires a non-whitespace character before it).

    /** The slash query at the caret: { start, prefix } or null when not active. */
    _slashQueryAtCaret() {
      const text = this.inputEl.value;
      const caret = this.inputEl.selectionStart;
      if (caret == null) return null;
      const before = text.slice(0, caret);
      const slash = before.lastIndexOf('/');
      if (slash === -1) return null;
      // Only a "/" at the start of a line counts: everything before it on that
      // line must be whitespace (covers column 0 and indented lines).
      const lineStart = before.lastIndexOf('\n') + 1;
      if (!/^\s*$/.test(before.slice(lineStart, slash))) return null;
      const prefix = before.slice(slash + 1);
      if (/\s/.test(prefix)) return null; // a space ends the command word
      return { start: slash, prefix };
    }

    _slashMenuUpdate() {
      const q = this._slashQueryAtCaret();
      if (!q) {
        this._slashMenuClose();
        return;
      }
      const needle = q.prefix.toLowerCase();
      const all = window.SLASH_COMMANDS || [];
      this.slashMenuItems = all.filter((c) => c.name.toLowerCase().startsWith(needle));
      this.slashMenuSelected = 0;
      if (!this.slashMenuItems.length) {
        this._slashMenuClose();
        return;
      }
      this.slashMenuOpen = true;
      this.slashMenuEl.innerHTML = '';
      this.slashMenuItems.forEach((cmd, i) => {
        const item = document.createElement('div');
        item.className = 'at-menu-item slash-menu-item' + (i === this.slashMenuSelected ? ' selected' : '');
        const icon = document.createElement('span');
        icon.className = 'at-menu-icon';
        icon.textContent = '⚡'; // local UI action (never sent to the LLM)
        const name = document.createElement('span');
        name.className = 'at-menu-name';
        name.textContent = '/' + cmd.name;
        item.appendChild(icon);
        item.appendChild(name);
        if (cmd.description) {
          const d = document.createElement('span');
          d.className = 'at-menu-path';
          d.textContent = cmd.description;
          d.title = cmd.description;
          item.appendChild(d);
        }
        item.addEventListener('mousedown', (ev) => {
          ev.preventDefault(); // keep the textarea focused for the caret set
          this.slashMenuSelected = i;
          this._slashMenuSelect();
        });
        this.slashMenuEl.appendChild(item);
      });
      this.slashMenuEl.classList.remove('hidden');
    }

    _slashMenuMove(delta) {
      if (!this.slashMenuOpen || !this.slashMenuItems.length) return;
      this.slashMenuSelected = (this.slashMenuSelected + delta + this.slashMenuItems.length) % this.slashMenuItems.length;
      const items = this.slashMenuEl.querySelectorAll('.slash-menu-item');
      items.forEach((el, i) => el.classList.toggle('selected', i === this.slashMenuSelected));
      const sel = items[this.slashMenuSelected];
      if (sel) sel.scrollIntoView({ block: 'nearest' });
    }

    /** Run the highlighted command against THIS view and clear the trigger. */
    _slashMenuSelect() {
      if (!this.slashMenuOpen || !this.slashMenuItems.length) return;
      const q = this._slashQueryAtCaret();
      const cmd = this.slashMenuItems[this.slashMenuSelected];
      if (!q || !cmd) {
        this._slashMenuClose();
        return;
      }
      // Remove the "/word" trigger text (keep any text after the caret), then run.
      const text = this.inputEl.value;
      const caret = this.inputEl.selectionStart;
      this.inputEl.value = text.slice(0, q.start) + text.slice(caret);
      this.inputEl.selectionStart = this.inputEl.selectionEnd = q.start;
      this._slashMenuClose();
      try {
        cmd.run(this);
      } catch (e) {
        console.warn(`[slash] command /${cmd.name} failed:`, e);
        this._addSystemNotice(`⚠️ Command /${cmd.name} failed: ${e?.message ?? e}`);
      }
      this.inputEl.focus();
    }

    _slashMenuClose() {
      this.slashMenuOpen = false;
      this.slashMenuItems = [];
      this.slashMenuSelected = 0;
      if (this.slashMenuEl) this.slashMenuEl.classList.add('hidden');
    }

    // ----------------------------------------------------------------- group bar
    _updateGroupBarVisibility() {
      // ST rework (complaint 2): a group is EITHER a spawned chat OR a user
      // chat with 2+ participants (manual groups) — the bar + controls show
      // for both.
      const isGroup = !!(this.meta && (this.meta.spawnedBy || (this.meta.participants || []).length >= 2));
      this.groupBarEl.classList.toggle('hidden', !isGroup);
      if (!isGroup) {
        this._setFloorChip(null);
        this._setSpeakingChip(null);
        this.currentSpeaker = null;
        this.groupControlsEl.classList.add('hidden');
        return;
      }
      this._renderGroupControls();
    }

    _setFloorChip(holder) {
      if (!holder) {
        this.groupFloorChipEl.classList.add('hidden');
        return;
      }
      this.groupFloorChipEl.classList.remove('hidden');
      this.groupFloorChipEl.textContent =
        holder === 'user' ? '🎤 Floor: user' : `🎤 Floor: ${participantDisplayName(holder)}`;
    }

    _setSpeakingChip(name) {
      if (!name) {
        this.groupSpeakingChipEl.classList.add('hidden');
        return;
      }
      this.groupSpeakingChipEl.classList.remove('hidden');
      this.groupSpeakingChipEl.textContent = `✍️ ${name}`;
    }

    _groupMemberNames() {
      const chat = this.meta;
      if (!chat) return [];
      const g = chat.group || {};
      if (g.order && g.order.length) return g.order.slice();
      const parts = chat.participants && chat.participants.length
        ? chat.participants.map(participantDisplayName)
        : [MAIN_AGENT_POOL_NAME, chat.spawnedAgent ?? 'subagent'];
      return parts;
    }

    async _renderGroupControls() {
      const chat = this.meta;
      if (!chat) return;
      // ST rework: members are CHARACTERS from the unified store (avatars +
      // names resolve from there); the legacy pool is only a fallback.
      await ensureAgentPool();
      const chars = await ensureCharacters();
      const charByName = (n) => chars.find((c) => c.name === n) || null;
      const g = chat.group || {};
      this.groupStrategySel.value = g.strategy || 'natural-order';
      this.groupHandlingSel.value = g.handling || 'swap-cards';
      this.groupMembersEl.innerHTML = '';
      const muted = new Set(g.muted || []);
      const names = this._groupMemberNames();
      names.forEach((name, i) => {
        const row = document.createElement('div');
        row.className = 'group-member' + (muted.has(name) ? ' muted' : '');
        const c = charByName(name);
        row.appendChild(c ? characterAvatarEl(c) : agentAvatarEl(name));
        const nm = document.createElement('span');
        nm.className = 'group-member-name';
        nm.textContent = name;
        nm.title = name;
        row.appendChild(nm);
        if (muted.has(name)) {
          const m = document.createElement('span');
          m.className = 'group-member-muted-tag';
          m.textContent = 'muted';
          row.appendChild(m);
        }
        const btns = document.createElement('span');
        btns.className = 'group-member-btns';
        const muteBtn = document.createElement('button');
        muteBtn.className = 'group-member-btn';
        muteBtn.textContent = muted.has(name) ? '🔊' : '🔇';
        muteBtn.title = muted.has(name) ? 'Unmute' : 'Mute';
        muteBtn.addEventListener('click', () => {
          const set = new Set((this.meta.group || {}).muted || []);
          if (set.has(name)) set.delete(name); else set.add(name);
          this._saveGroupSettings({ muted: [...set] });
        });
        btns.appendChild(muteBtn);
        const upBtn = document.createElement('button');
        upBtn.className = 'group-member-btn';
        upBtn.textContent = '↑';
        upBtn.title = 'Move up';
        upBtn.disabled = i === 0;
        upBtn.addEventListener('click', () => this._reorderMember(i, -1));
        btns.appendChild(upBtn);
        const downBtn = document.createElement('button');
        downBtn.className = 'group-member-btn';
        downBtn.textContent = '↓';
        downBtn.title = 'Move down';
        downBtn.disabled = i === names.length - 1;
        downBtn.addEventListener('click', () => this._reorderMember(i, 1));
        btns.appendChild(downBtn);
        const infoBtn = document.createElement('button');
        infoBtn.className = 'group-member-btn';
        infoBtn.textContent = 'ℹ';
        infoBtn.title = 'Agent info';
        infoBtn.addEventListener('click', () => {
          // ST rework: the Agents panel is now the character manager — open
          // this member's card in its editor.
          window.Panels.show('agents');
          window.Panels.activate('agents');
          if (typeof openCharacterEditor === 'function') openCharacterEditor(name);
        });
        btns.appendChild(infoBtn);
        const rmBtn = document.createElement('button');
        rmBtn.className = 'group-member-btn group-member-btn-remove';
        rmBtn.textContent = '✕';
        rmBtn.title = 'Remove member';
        rmBtn.addEventListener('click', () => this._removeMember(name));
        btns.appendChild(rmBtn);
        row.appendChild(btns);
        this.groupMembersEl.appendChild(row);
      });
      // Add-member select: every stored character not already in the chat
      // (ST group-edit pattern — explicit, user-driven membership).
      this.groupAddMemberSel.innerHTML = '';
      const inChat = new Set(names);
      const candidates = chars.filter((c) => !inChat.has(c.name));
      if (!candidates.length) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = '(all characters are already in this chat)';
        opt.disabled = true;
        opt.selected = true;
        this.groupAddMemberSel.appendChild(opt);
      } else {
        for (const c of candidates) {
          const opt = document.createElement('option');
          opt.value = c.name;
          opt.textContent = c.name + (c.description ? ` — ${c.description.slice(0, 40)}` : '');
          this.groupAddMemberSel.appendChild(opt);
        }
      }
    }

    _reorderMember(index, delta) {
      const chat = this.meta;
      if (!chat) return;
      const names = this._groupMemberNames();
      const j = index + delta;
      if (j < 0 || j >= names.length) return;
      [names[index], names[j]] = [names[j], names[index]];
      this._saveGroupSettings({ order: names });
    }

    async _removeMember(name) {
      const chat = this.meta;
      if (!chat) return;
      if (!confirm(`Remove ${name} from this group chat?`)) return;
      // The 'main' pseudo-participant (displayed as the main character's name)
      // anchors spawned groups — it cannot leave. Map the display name back to
      // the raw participant key for the IPC call.
      const parts = chat.participants || [];
      const raw = name === MAIN_AGENT_POOL_NAME && parts.includes('main') ? 'main' : name;
      if (raw === 'main') {
        this._addSystemNotice('The main character cannot be removed from the group.');
        return;
      }
      try {
        // ST rework (complaint 2): explicit remove — dedicated IPC in main
        // (chat:remove-member) updates participants/order, posts the leave
        // notice and emits group-updated.
        const updated = await window.assistant.chatRemoveMember(this.chatId, raw);
        if (updated) {
          this.meta = updated;
          this._updateCharBar();
          this._updateGroupBarVisibility();
        }
      } catch (e) {
        this._addSystemNotice(`Failed to remove member: ${e?.message ?? e}`);
      }
    }

    async _saveGroupSettings(patch, participants) {
      const chat = this.meta;
      if (!chat) return;
      const g = { ...(chat.group || {}), ...patch };
      if (g.muted && !g.muted.length) delete g.muted;
      if (g.order && !g.order.length) delete g.order;
      try {
        const updated = await window.assistant.chatGroupSet(this.chatId, g, participants);
        if (updated) {
          this.meta = updated;
          this._renderGroupControls();
        }
      } catch (e) {
        this._addSystemNotice(`Failed to save group settings: ${e?.message ?? e}`);
      }
    }

    // ----------------------------------------------------------- restored messages
    _renderRestoredUserMessage(msg, previewsByName, ts) {
      const parts = Array.isArray(msg.content) ? msg.content : null;
      let text;
      if (parts) {
        const firstText = parts.find((p) => p && p.type === 'text' && typeof p.text === 'string');
        text = firstText ? firstText.text : '';
      } else {
        text = msg.content;
      }
      const el = document.createElement('div');
      el.className = 'msg user';
      if (msg.id) el.dataset.msgId = msg.id;
      const content = document.createElement('div');
      content.className = 'msg-content';
      if (parts) {
        const strip = document.createElement('div');
        strip.className = 'msg-attachments';
        let hasThumb = false;
        let firstTextSkipped = false;
        for (const p of parts) {
          if (!p) continue;
          if (p.type === 'text' && !firstTextSkipped) {
            firstTextSkipped = true;
            continue; // the first text part is the message body, not an attachment
          }
          if (p.type === 'image_url' && p.image_url && p.image_url.url) {
            const img = document.createElement('img');
            img.className = 'msg-attachment-thumb';
            img.src = p.image_url.url;
            img.alt = 'attachment';
            img.title = 'attachment';
            img.addEventListener('click', () => openLightbox(p.image_url.url));
            strip.appendChild(img);
            hasThumb = true;
          } else if (p.type === 'text' && typeof p.text === 'string') {
            const firstLine = p.text.trim().split('\n')[0] || '';
            let name = '';
            let isImagePlaceholder = false;
            if (firstLine.startsWith('File: ')) name = firstLine.slice(6);
            else if (firstLine.startsWith('PDF: ')) name = firstLine.slice(5);
            else if (firstLine.startsWith('[image')) {
              isImagePlaceholder = true;
              const m = firstLine.match(/:\s*(.+?)\s*—?/);
              name = m ? m[1] : 'image';
            }
            if (!name) continue;
            const preview = previewsByName.get(name);
            const thumb = document.createElement('div');
            thumb.className = 'msg-attachment';
            if (preview) {
              const img = document.createElement('img');
              img.className = 'msg-attachment-thumb';
              img.src = preview;
              img.alt = name;
              img.title = name;
              img.addEventListener('click', () => openLightbox(preview));
              thumb.appendChild(img);
            } else {
              const icon = document.createElement('span');
              icon.className = 'msg-attachment-icon';
              icon.textContent = '📄';
              thumb.appendChild(icon);
            }
            const label = document.createElement('span');
            label.className = 'msg-attachment-name';
            label.textContent = name;
            label.title = name;
            thumb.appendChild(label);
            strip.appendChild(thumb);
            hasThumb = true;
          }
        }
        if (hasThumb) content.appendChild(strip);
      }
      const body = document.createElement('div');
      body.className = 'msg-body';
      content.appendChild(body);
      appendMeta(content, ts ?? msg.ts ?? Date.now());
      el.appendChild(makeAvatarEl('user'));
      el.appendChild(content);
      this.messagesEl.appendChild(el);
      renderMarkdownInto(body, text);
      attachMsgControls(el);
    }

    _renderRestoredAssistantMessage(text, ts, agentName, msgId) {
      if (agentName === 'system') {
        this._addSystemNotice(text, msgId);
        return;
      }
      // Item 4: always show the avatar + name line (1-on-1 included).
      const name = agentName || MAIN_AGENT_POOL_NAME;
      const el = document.createElement('div');
      el.className = 'msg assistant';
      if (msgId) el.dataset.msgId = msgId;
      el.appendChild(agentAvatarEl(name));
      const content = document.createElement('div');
      content.className = 'msg-content';
      const nameEl = document.createElement('div');
      nameEl.className = 'msg-agent-name';
      nameEl.textContent = name;
      content.appendChild(nameEl);
      const body = document.createElement('div');
      body.className = 'msg-body';
      content.appendChild(body);
      appendMeta(content, ts);
      el.appendChild(content);
      this.messagesEl.appendChild(el);
      renderMarkdownInto(body, text);
      attachMsgControls(el);
    }

    _renderRestoredToolEntry(call, result, ts) {
      const el = document.createElement('div');
      el.className = 'msg tool' + (result && result.isError ? ' error' : '');
      const name = document.createElement('span');
      name.className = 'tool-name';
      name.textContent = `🔧 ${call.function.name}`;
      el.appendChild(name);
      const args = summarizeToolArgs(call.function.arguments);
      if (args) {
        const a = document.createElement('span');
        a.className = 'tool-args';
        a.textContent = ` — ${args}`;
        el.appendChild(a);
      }
      if (result) appendToolResult(el, result);
      appendMeta(el, ts);
      this.messagesEl.appendChild(el);
    }

    // ------------------------------------------------------------------- dispose
    /** Called when the tab is closed (D1: the runtime keeps running). */
    dispose() {
      if (this._ro) {
        this._ro.disconnect();
        this._ro = null;
      }
      // B8: stop the approval countdown too — a tab closed mid-countdown must
      // not keep its interval running (the main-side timer is authoritative and
      // still auto-denies; this only stops the renderer's mirror).
      this._stopApprovalCountdown();
      // TTS: drop this chat's streaming session + queued speech so a closed
      // tab doesn't keep playing (or queueing) audio after its DOM is gone.
      window.__ttsStopChat?.(this.chatId);
      this._closeCharPopover();
      if (this.busyTimerInterval) clearInterval(this.busyTimerInterval);
      if (this.streamRenderTimer) clearTimeout(this.streamRenderTimer);
      if (this.thinkingRenderTimer) clearTimeout(this.thinkingRenderTimer);
      if (this.contextNoticeTimer) clearTimeout(this.contextNoticeTimer);
      for (const t of this.chipTimers.values()) clearTimeout(t);
    }
  }

  window.ChatView = ChatView;
})();
