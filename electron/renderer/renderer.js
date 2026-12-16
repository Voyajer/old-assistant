// Renderer: chat UI + tabbed terminal pane (M2), now dockable panels.
// Talks to the main process via window.assistant (preload bridge).
//
// Phase 3 (Subtask 4): the terminal and chat panes are registered as dockable
// panels with the docking manager (docking.js, window.Panels). The terminal's
// xterm instances re-fit via the panel's onActivate/onResize hooks.

// ---------- Terminal pane (M2) ----------

// xterm.js UMD spreads its exports onto the global (window.Terminal is the class).
// The addon-fit UMD instead sets window.FitAddon to the module object, so the
// constructor lives at window.FitAddon.FitAddon. Handle both shapes.
const FitAddonCtor =
  typeof window.FitAddon === 'function' ? window.FitAddon : window.FitAddon.FitAddon;

const tabsEl = document.getElementById('tabs');
const viewsEl = document.getElementById('terminal-views');
const newTabBtn = document.getElementById('btn-new-tab');

/** id -> { term, fit, viewEl, tabEl, label } */
const tabs = new Map();
let activeTabId = null;
let tabCounter = 0;

function makeTabId() {
  tabCounter += 1;
  return `term-${tabCounter}`;
}

function fitActive() {
  const t = tabs.get(activeTabId);
  if (t) {
    try {
      t.fit.fit();
      window.assistant.ptyResize(t.id, t.term.cols, t.term.rows);
    } catch {
      // Container may be hidden/zero-sized; ignore.
    }
  }
}

// ---------- Dockable panels (Phase 3, Subtask 4) ----------
// The terminal and chat panes are registered with the docking manager
// (docking.js). Each panel's content() moves the existing pane element into
// the manager's persistent container, so all existing DOM/IDs keep working.
//
// IMPORTANT: this block runs BEFORE Panels.init() (below), and the terminal
// state (tabs, activeTabId) is already declared above, so the onActivate hook
// (fitActive) is safe to call during init.

const terminalPaneEl = document.getElementById('terminal-pane');

// ---------- P1.5: multi-chat tabs (one ChatView per open chat) ----------
// The old single global chat pane is gone. Each open chat is a dockable tab
// `chat:<id>` holding one ChatView instance (chat-view.js) with its OWN DOM +
// state. This registry maps chatId -> { view, panelId }; the UIEvent router
// below dispatches every chat-scoped event to the right view, so background
// tabs keep running while hidden (D1).
const chatViews = new Map(); // chatId -> ChatView
let activeChatPanelId = null; // the docked tab currently visible (for TTS etc.)
// Chats deleted this session (ids). The router below refuses to create tabs
// for them: a deleted chat's dying runtime can still emit events (task-done
// from an aborted turn, queue updates, …), and the chat-scoped fallback used
// to RESURRECT a fresh tab for the dead chat on any such event — whose input
// then sent messages to the wrong chat (task:run's currentChat fallback) or
// nowhere, i.e. a "broken" text box. Bounded (FIFO) so it cannot grow forever.
const deletedChatIds = new Set();
const DELETED_CHAT_IDS_MAX = 100;
function rememberDeletedChat(chatId) {
  if (!chatId) return;
  deletedChatIds.add(chatId);
  while (deletedChatIds.size > DELETED_CHAT_IDS_MAX) {
    const oldest = deletedChatIds.values().next().value;
    deletedChatIds.delete(oldest);
  }
}

/** Panel id for a chat: `chat:<id>`. */
function chatPanelId(chatId) {
  return 'chat:' + chatId;
}
/** The ChatView for a chat, if its tab exists. */
function getChatView(chatId) {
  const entry = chatViews.get(chatId);
  return entry ? entry.view : null;
}
/** The currently active (visible) view — used by global helpers (TTS etc.). */
function activeChatView() {
  if (!activeChatPanelId) return null;
  for (const entry of chatViews.values()) {
    if (entry.panelId === activeChatPanelId) return entry.view;
  }
  return null;
}
/** The active view's chat id (null when no tab is visible). */
function activeChatId() {
  const v = activeChatView();
  return v ? v.chatId : null;
}
/** Refresh the Chats panel list, but only while it is actually visible. */
function refreshChatList() {
  if (Panels.isVisible('chats')) openChatList();
}

/**
 * The UIEvent ROUTER. Main stamps `chatId` on every event (emit() in index.ts),
 * so chat-scoped events go to their view's handleEvent(); global/app-level
 * events are handled here. This replaces the old single global switch that
 * assumed one chat.
 */
function routeUIEvent(e) {
  // --- Global / app-level events (never routed to a view) ---
  switch (e.type) {
    case 'log':
      console.log(`[main:${e.level}] ${e.message}`);
      return;
    case 'emergency-stop':
      showEmergencyBanner();
      return;
    case 'task-updated':
      // Item 22 (D2): per-chat lists — the panel always shows the ACTIVE tab's
      // list, so a mutation from ANY chat just triggers a re-fetch scoped to
      // the active chat (refreshTaskPanel passes its chatId; main resolves the
      // right projectId). We don't apply e.summary directly: it belongs to the
      // mutating chat, which may not be the one on screen.
      if (taskPanelLoaded) refreshTaskPanel();
      return;
    case 'timer-fired': {
      // Item 16 (D3): a timer fired (one-shot timers are removed, recurring
      // ones re-armed) — keep the Timers panel in sync while it is visible.
      // NOTE: no `return` here — this event is ALSO chat-scoped and must fall
      // through to the owning view's handleEvent() (its chip + system notice).
      if (Panels.isVisible('timers')) refreshTimersPanel();
      break;
    }
    case 'agent-spawned': {
      // A subagent chat was spawned: open its tab (main already has the
      // runtime — chatOpen just restores history + sends chat:opened, which
      // creates/activates the tab). Chip on the main chat's status bar.
      if (!getChatView(e.spawnedChatId)) {
        window.assistant.chatOpen(e.spawnedChatId);
      } else {
        Panels.activate(chatPanelId(e.spawnedChatId));
      }
      const mainView = getChatView(e.mainChatId);
      if (mainView) mainView._showChip(mainView.agentChipEl, 'agent', `🤖 ${e.agentName} spawned`);
      refreshChatList();
      return;
    }
    case 'agent-ended': {
      const mainView = getChatView(e.mainChatId);
      if (mainView) mainView._showChip(mainView.agentChipEl, 'agent', `🏁 ${e.agentName ?? 'agent'} ended (${e.status})`);
      refreshChatList();
      return;
    }
    case 'agent-status':
      return; // no persistent indicator (chip is only for spawn/end)
    case 'chat-deleted': {
      // The chat was deleted — drop the tab WITHOUT calling chatClose (main
      // already purged it). Main still re-points currentChat at the next
      // chat, but sends NO chat:opened — the user stays on the Chats tab.
      rememberDeletedChat(e.chatId);
      removeChatTab(e.chatId, false);
      return;
    }
    case 'agent-updated': {
      // An agent definition changed — refresh avatars in every open view +
      // the Agents panel (the pool cache is invalidated).
      agentPoolCache = null;
      refreshAgentsPanel();
      for (const entry of chatViews.values()) entry.view.refreshAvatars();
      return;
    }
    case 'character-updated': {
      // ST-style rework: a character card changed — invalidate the shared
      // cache, refresh every open view's selector bar + the Agents panel
      // (which now owns the character grid).
      charactersCache = null;
      window.charactersCache = null;
      ttsVoiceCache = null; // Fix 4: per-character TTS voices may have changed
      void ensureCharacters(); // re-fetch the store so chat-bubble + group-row avatars pick up the change
      for (const entry of chatViews.values()) entry.view._updateCharBar();
      if (agentsPanelLoaded) refreshAgentsPanel();
      return;
    }
    case 'character-removed': {
      // ST-style rework: a character was deleted — same cache/bar refresh.
      // Referenced chats get their own group-updated from main.
      charactersCache = null;
      window.charactersCache = null;
      ttsVoiceCache = null; // Fix 4: the removed character's voice is gone
      void ensureCharacters(); // re-fetch the store so chat-bubble + group-row avatars pick up the change
      for (const entry of chatViews.values()) entry.view._updateCharBar();
      if (agentsPanelLoaded) refreshAgentsPanel();
      return;
    }
    case 'character-changed': {
      // ST-style rework: a chat's main character was switched. Route to the
      // owning view IF it exists — but never create a tab on demand (a
      // background-chat switch must not pop its tab open).
      const cv = getChatView(e.chatId);
      if (cv) cv.handleEvent(e);
      refreshChatList();
      return;
    }
    case 'group-updated': {
      // ST-style rework: membership/group settings changed on disk. Same rule
      // as character-changed: update an open view, never spawn a tab.
      const gv = getChatView(e.chatId);
      if (gv) gv.handleEvent(e);
      return;
    }
    default:
      break;
  }
  // --- chat-rotated: e.chatId is the NEW id; route to the OLD chat's tab. ---
  if (e.type === 'chat-rotated') {
    handleChatRotated(e.fromChatId, e.chatId, e.reason);
    return;
  }
  // --- Chat-scoped events → the owning view (created on demand for safety). ---
  const chatId = e.chatId;
  if (!chatId) return;
  let entry = chatViews.get(chatId);
  if (!entry) {
    // Never resurrect a tab for a chat deleted this session: its runtime's
    // abort/teardown events (task-done 'stopped', queue updates) arrive AFTER
    // `chat-deleted` and would otherwise spawn a fresh tab for the dead chat —
    // whose input sends to a chat that no longer exists (task:run's
    // currentChat fallback) and whose focus-stealing activation makes the real
    // tabs' textboxes appear broken.
    if (deletedChatIds.has(chatId)) return;
    createChatTab(chatId, null);
    entry = chatViews.get(chatId);
    if (!entry) return;
  }
  entry.view.handleEvent(e);
}

/**
 * Create a tab for `chat` (a ChatMeta, or null = fresh/unsaved chat). Returns
 * the panel id. No-op if the tab already exists (then just activate it). The
 * view is built into the panel's persistent container and restored from
 * chat.messages if present. `previews` (attachment id → data URL) joins with
 * chat.attachments for the restored image placeholders.
 */
function createChatTab(chatId, chat, previews) {
  if (!chatId) return null;
  const existing = chatViews.get(chatId);
  if (existing) {
    if (chat) existing.view.setMeta(chat);
    // Issue 5: a tab can be HIDDEN (leaf ✕ / Window menu) without being
    // closed — activate() is a no-op for hidden panels, so show it first.
    if (!Panels.isVisible(existing.panelId)) Panels.show(existing.panelId);
    Panels.activate(existing.panelId);
    return existing.panelId;
  }
  const panelId = chatPanelId(chatId);
  const view = new ChatView(chatId, CHAT_VIEW_CALLBACKS);
  Panels.add({
    id: panelId,
    title: (chat && chat.title) || 'New chat',
    icon: '💬',
    closable: true,
    content: (containerEl) => {
      view.build(containerEl, chat);
    },
    onActivate: () => {
      activeChatPanelId = panelId;
      // Feed the Thinking window panel with this view's current stream.
      syncThinkingFromView(view);
    },
    onClose: () => closeChatTab(chatId),
  });
  chatViews.set(chatId, { view, panelId });
  if (chat) view.restore(chat, previews || null); // render the persisted history
  Panels.activate(panelId);
  // A freshly opened chat must be immediately typeable. The delete-all path is
  // the case this exists for: the user's last click was a confirm-dialog OK in
  // the Chats list, and nothing re-focuses the composer afterwards — when the
  // focused ✕ button's row is re-rendered away, focus falls back to <body> and
  // keystrokes go nowhere. Focusing here (also covering chat-list clicks /
  // File → New Chat) only takes focus from a NON-editable element: if the user
  // is typing somewhere else (e.g., a background chat's tab re-opened by an
  // event while they type in another view), its focus is left alone.
  requestAnimationFrame(() => {
    const entry = chatViews.get(chatId); // may be gone (tab removed) by now
    if (!entry) return;
    const inputEl = entry.view.inputEl;
    if (!inputEl || inputEl.disabled) return;
    const ae = document.activeElement;
    if (ae && ae !== inputEl && ae !== document.body &&
        (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable)) {
      return; // don't steal focus from another editable element
    }
    inputEl.focus();
  });
  return panelId;
}

/**
 * Remove a chat's tab. `notifyMain` true = the user closed it (D1: main keeps
 * the runtime running in the background); false = main already handled it
 * (chat-deleted / rotation).
 */
function removeChatTab(chatId, notifyMain) {
  const entry = chatViews.get(chatId);
  if (!entry) return;
  viewDispose(entry.view);
  chatViews.delete(chatId);
  thinkingByChat.delete(chatId);
  if (activeChatPanelId === entry.panelId) {
    activeChatPanelId = null;
    // Re-point the active-chat state at the next remaining chat tab instead of
    // leaving it dangling: every consumer of activeChatView() (TTS queue,
    // task panel, speech notices, activeThinkingState) must resolve to a LIVE
    // view, not a removed panel id (otherwise they silently no-op for the
    // remaining chats — e.g. a stale active id makes the panel look dead).
    // NOTE: this is pure bookkeeping — it never activates/focuses a panel, so
    // deleting a chat cannot move the user off the Chats tab.
    for (const [id, e2] of chatViews) {
      if (e2.panelId && Panels.isVisible(e2.panelId)) {
        activeChatPanelId = e2.panelId;
        break;
      }
    }
  }
  // Issue 5: fully REMOVE the panel, not just hide it. A hidden leftover would
  // make Panels.add() a no-op on reopen (it bails when the id already exists),
  // so a closed chat could never be re-opened from Previous Chats. Removing it
  // also drops the stale container DOM (the view is disposed above).
  Panels.remove(entry.panelId);
  if (notifyMain !== false) window.assistant.chatClose(chatId);
  refreshChatList();
}

/** Close a chat tab (the user clicked the hover-✕). */
function closeChatTab(chatId) {
  removeChatTab(chatId, true);
}

/** Re-title a tab (chat:title-changed / after first reply). */
function setChatTabTitle(chatId, title) {
  const entry = chatViews.get(chatId);
  if (!entry) return;
  Panels.setTitle(entry.panelId, title || 'New chat');
}

/** The shared callbacks a ChatView uses to reach renderer.js globals. */
const CHAT_VIEW_CALLBACKS = {
  // Thinking window panel: a view pushes its stream state (text, streaming).
  onThinkingState(chatId, text, streaming) {
    thinkingByChat.set(chatId, { text, streaming });
    if (activeChatPanelId === chatPanelId(chatId)) renderThinkingPanel();
  },
  // Context panel meter: show the most recent chat's usage.
  onContextUsage(used, max) {
    ctxUsage = { used, max };
    renderContextMeter();
  },
  // A context item was added/evicted/reloaded — refresh the Context panel's
  // list while it is visible.
  onContextNotification() {
    if (ctxPanelBuilt && Panels.isVisible('context')) refreshContextPanel();
  },
};

// Per-chat thinking stream snapshots (feeds the global Thinking window panel,
// which shows the ACTIVE chat's stream). Keyed by chatId.
const thinkingByChat = new Map(); // chatId -> { text, streaming }
/** The active view's thinking snapshot (for the window panel). */
function activeThinkingState() {
  if (!activeChatPanelId) return { text: '', streaming: false };
  for (const [chatId] of thinkingByChat) {
    if (chatPanelId(chatId) === activeChatPanelId) return thinkingByChat.get(chatId);
  }
  return { text: '', streaming: false };
}
/** Feed the Thinking window panel with the active view's current stream. */
function syncThinkingFromView(view) {
  if (!view) return;
  // The snapshot already lives in thinkingByChat (pushed by the view via
  // onThinkingState); just re-render the window panel for the active chat.
  renderThinkingPanel();
}
/** The Context panel meter's latest usage (updated by whichever chat reports). */
let ctxUsage = null;
// Set once buildContextPanel has created the panel's DOM refs.
let ctxPanelBuilt = false;
function renderContextMeter() {
  if (!ctxPanelMeterFill || !ctxUsage) return;
  const frac = ctxUsage.max > 0 ? ctxUsage.used / ctxUsage.max : 0;
  const pct = Math.min(100, Math.round(frac * 100));
  ctxPanelMeterFill.style.width = pct + '%';
  ctxPanelMeterFill.className = 'context-meter-fill ' + meterClass(frac);
  if (ctxPanelMeterText) ctxPanelMeterText.textContent = fmtTokens(ctxUsage.used) + ' / ' + fmtTokens(ctxUsage.max);
  if (ctxPanelMeterPct) ctxPanelMeterPct.textContent = pct + '%';
}

/**
 * A chat rotated to a fresh id (start_new_chat): main re-keyed the runtime, so
 * replace the OLD tab with a fresh one for the new id.
 */
function handleChatRotated(oldChatId, newChatId, reason) {
  if (!oldChatId || !newChatId) return;
  removeChatTab(oldChatId, false); // no chatClose — main already re-keyed it
  createChatTab(newChatId, { id: newChatId, title: '', messages: [] });
}

/** Dispose helper (ChatView.dispose may be absent on older builds). */
function viewDispose(view) {
  if (view && typeof view.dispose === 'function') view.dispose();
}

// ---------- Multi-agent (Phase 4): chat list as its own tab ----------
// The chat list (past chats) is now a dockable tab alongside 'Chat' (not a
// button-toggled panel above the input row). Its elements are static DOM
// (index.html #chat-list), so the refs are declared HERE (before Panels.init)
// so the 'chats' panel's content()/onActivate can use them during init.
const chatListEl = document.getElementById('chat-list');
const chatListItemsEl = document.getElementById('chat-list-items');
const btnChatNew = document.getElementById('btn-chat-new');

// The agent pool (agents + presets) cached for avatar/name lookups in the chat
// list + group controls. Loaded lazily (ensureAgentPool) so the chat-list tab
// can show per-agent avatars without a hard dependency on the Agents panel.
let agentPoolCache = null;
/** The main agent's pool name (the one the user talks to; never spawnable). */
const MAIN_AGENT_POOL_NAME = 'Assistant';

// Fix 4: per-character TTS voices (name → voice) — fetched lazily once and
// invalidated by character-updated / character-removed events.
let ttsVoiceCache = null; // Map<characterName, voice> | null
async function loadCharacterVoices() {
  if (ttsVoiceCache) return ttsVoiceCache;
  const m = new Map();
  try {
    const list = await window.assistant.charactersList();
    for (const c of list ?? []) {
      try {
        const rec = await window.assistant.charactersGet(c.name);
        const v = rec?.assistant?.voice ?? '';
        if (v) m.set(c.name, v);
      } catch { /* skip unreadable record */ }
    }
  } catch { /* keep empty — global default applies */ }
  ttsVoiceCache = m;
  return m;
}

/** Fix 4: resolve the TTS voice for a speaker name. Returns null when the
 *  speaker has no per-character voice (main then falls back to the global
 *  Settings default, then the provider fallback). */
async function resolveTtsVoiceForSpeaker(speaker) {
  const name = String(speaker ?? '').trim();
  if (!name) return null;
  const m = await loadCharacterVoices();
  if (m.has(name)) return m.get(name);
  const lower = name.toLowerCase();
  for (const [k, v] of m) if (k.toLowerCase() === lower) return v;
  return null;
}
/** Map a participant key ('main' or a subagent name) to its display name. */
function participantDisplayName(name) {
  return name === 'main' ? MAIN_AGENT_POOL_NAME : name;
}
/** Fetch (and cache) the agent pool. Never throws. */
async function ensureAgentPool() {
  if (agentPoolCache) return agentPoolCache;
  try {
    agentPoolCache = await window.assistant.agentList();
  } catch {
    agentPoolCache = { agents: [], presets: [] };
  }
  return agentPoolCache;
}
/** Find an agent definition by (display) name, or null. */
function agentDefByName(name) {
  if (!agentPoolCache) return null;
  return (agentPoolCache.agents || []).find((a) => a.name === name) || null;
}
/** A small avatar element for an agent. ST-style rework: the unified
 *  character store is consulted FIRST — avatars picked in the editor live on
 *  the card (the legacy pool was retired by the migration and its entries
 *  carry no avatars). The pool is only a fallback, then an initial. When the
 *  store cache isn't loaded yet, ensureCharacters() re-applies avatars once
 *  it lands (refreshChatAvatars). */
function agentAvatarEl(name) {
  const c = (charactersCache || []).find((x) => x.name === name);
  if (c) return characterAvatarEl(c);
  const def = agentDefByName(name);
  const av = document.createElement('span');
  av.className = 'agent-avatar';
  if (def && def.avatar) {
    const img = document.createElement('img');
    img.src = def.avatar;
    img.alt = name;
    av.appendChild(img);
  } else {
    av.classList.add('fallback');
    av.textContent = (name || '?').trim()[0].toUpperCase();
  }
  return av;
}

// ---------- ST-style rework: character store cache (per-chat selector) ----------
// The per-chat "🎭" selector (chat-view.js) lists every character from the
// unified store. One shared cache — invalidated by character-updated/removed.
let charactersCache = null; // CharacterSummary[] | null
window.charactersCache = null; // chat-view.js reads this for popover rows

async function ensureCharacters() {
  if (charactersCache) return charactersCache;
  try {
    charactersCache = await window.assistant.charactersList();
  } catch {
    charactersCache = [];
  }
  window.charactersCache = charactersCache;
  // The store cache just landed — re-apply avatars in every open view so
  // bubbles rendered before this fetch (initials fallback) pick up the
  // portraits stored on the character cards.
  refreshChatAvatars();
  return charactersCache;
}

/** A small avatar element for a character summary (data-URL or initial). */
function characterAvatarEl(c) {
  const av = document.createElement('span');
  av.className = 'agent-avatar';
  if (c && c.avatar) {
    const img = document.createElement('img');
    img.src = c.avatar;
    img.alt = c.name;
    av.appendChild(img);
  } else {
    av.classList.add('fallback');
    av.textContent = ((c && c.name) || '?').trim()[0].toUpperCase();
  }
  return av;
}

/** Close every open character popover except `exceptView`'s (one at a time). */
function closeAllCharPopovers(exceptView) {
  for (const entry of chatViews.values()) {
    if (entry.view !== exceptView) entry.view._closeCharPopover();
  }
}
window.closeAllCharPopovers = closeAllCharPopovers;

// P1.5: the group bar + controls are PER-CHAT now (ChatView in chat-view.js) —
// each cloned template has its own #group-bar, wired in ChatView._wire(). The
// static refs/functions that lived here are gone.

Panels.register({
  id: 'terminal',
  title: 'Terminal',
  icon: '⌨',
  defaultLocation: 'top',
  defaultSize: 300,
  content: (containerEl) => {
    // Move the whole terminal pane (tab bar + xterm views) into the panel.
    containerEl.appendChild(terminalPaneEl);
  },
  onActivate: () => {
    // The panel became visible: re-fit the active xterm to the new size.
    requestAnimationFrame(fitActive);
  },
  onResize: () => {
    // The panel's container was resized (divider drag / float resize).
    requestAnimationFrame(fitActive);
  },
});

// P1.5: there is no static 'chat' panel anymore — each open chat creates its
// own dockable tab `chat:<id>` via createChatTab() (above). The first tab is
// created at startup once the current chat is known (see init below).

// ---------- Multi-agent (Phase 4): chat list as its own tab ----------
// The chat list (past chats) is a dockable tab alongside 'Chat'. Each entry
// shows the title, last activity, the active agents (avatars/names for
// multi-agent; the subagent name for spawned; a "closed" badge for closed
// spawned chats), and a current-chat indicator. Clicking a row opens that
// chat (including closed spawned chats, which stay readable via read_chat).
Panels.register({
  id: 'chats',
  title: 'Chats',
  icon: '🗂',
  defaultLocation: 'bottom',
  defaultSize: 260,
  content: (containerEl) => {
    // Move the chat-list element (header + items) into the panel.
    containerEl.appendChild(chatListEl);
  },
  onActivate: () => {
    // Refresh the list whenever the tab is shown (titles/order/agents may
    // have changed).
    openChatList();
  },
});

// ---------- Phase 5 (Subtask 6): Context panel (dockable) ----------
// Shows the context-usage meter (larger), the list of items currently in the
// context window (with ✕ delete), and the image auto-limit settings.
// (These refs are assigned inside buildContextPanel, which runs during
// Panels.init() below — so they must be declared before that call.)
let ctxPanelMeterFill = null;
let ctxPanelMeterText = null;
let ctxPanelMeterPct = null;

Panels.register({
  id: 'context',
  title: 'Context',
  icon: '📦',
  defaultLocation: 'right',
  defaultSize: 320,
  content: (containerEl) => {
    buildContextPanel(containerEl);
  },
  onActivate: () => {
    // Refresh the item list + settings when the panel is shown.
    refreshContextPanel();
  },
});

// ---------- Thinking / reasoning display (Phase 3, Part C) ----------
// The model's reasoning stream ('thinking' UIEvents) is shown either as a
// collapsible bubble in the chat (default) or in a dockable "Thinking" panel
// (window mode). P1.5: the per-chat stream state now lives in each ChatView
// (chat-view.js) + the thinkingByChat snapshot map above; this global section
// only keeps the display MODE and the window-panel refs. The mode comes from
// config (ui.thinkingDisplay), changeable at runtime via the Settings overlay.
//
// NOTE: the panel is ALWAYS registered (docking.js has no unregister). In
// 'bubble' mode its content shows a note; in 'window' mode it shows the live
// stream of the ACTIVE chat. The refs below are assigned inside
// buildThinkingPanel, which runs during Panels.init() — so they must be
// declared before that call.
let thinkingDisplayMode = 'bubble'; // 'bubble' | 'window'
let thinkingPanelBody = null;       // the Thinking panel's body (window mode)
let thinkingPanelNote = null;       // the Thinking panel's "bubble mode" note
let thinkingPanelEl = null;         // the Thinking panel's container (empty-state hiding)

Panels.register({
  id: 'thinking',
  title: 'Thinking',
  icon: '🧠',
  defaultLocation: 'right',
  defaultSize: 360,
  // The Thinking panel is only part of the layout in 'window' mode. In the
  // default 'bubble' mode it is hidden (and excluded from the default layout
  // tree); syncThinkingPanelVisibility() shows/hides it per the setting.
  hiddenByDefault: true,
  content: (containerEl) => {
    buildThinkingPanel(containerEl);
  },
  onActivate: () => {
    // Re-render the current thinking text when the panel is shown.
    renderThinkingPanel();
  },
});

// ---------- Memory graph panel (MCP memory server) ----------
// A force-directed graph of the assistant's long-term memories (cytoscape.js),
// with a click-to-edit form (Save/Delete) and a Refresh button. The data comes
// from the main process (memory:graph / memory:update / memory:delete /
// memory:refresh IPC), which talks to the MCP memory server. The refs below
// are assigned inside buildMemoryPanel, which runs during Panels.init() — so
// they must be declared before that call.
let memPanelEl = null;        // the panel container (for the cytoscape instance)
let memCy = null;             // the live cytoscape instance (null until first fetch)
let memStatusEl = null;       // status line (counts / truncated note / errors)
let memGraphEl = null;        // the graph canvas container
let memEditEl = null;         // the edit form (hidden until a node is clicked)
let memEditNameEl = null;     // the edit form's title (entity name)
let memEditTextEl = null;     // the edit form's textarea
let memEditSaveBtn = null;
let memEditDeleteBtn = null;
let memEditStatusEl = null;   // transient save/delete feedback line
let memRefreshBtn = null;
let memScopeSelect = null;    // item 36: the scope dropdown ('global' + agents)
let memSelectedId = null;     // the currently selected node id (null = none)
let memLoaded = false;        // true once the first fetch has completed
let memScope = 'global';      // item 36: the scope currently shown/edited

Panels.register({
  id: 'memory',
  title: 'Memory',
  icon: '🧠',
  defaultLocation: 'right',
  defaultSize: 420,
  content: (containerEl) => {
    buildMemoryPanel(containerEl);
  },
  onActivate: () => {
    // Fetch the graph the first time the panel is shown, then re-fit the
    // cytoscape instance to the (possibly new) container size.
    if (!memLoaded) refreshMemoryGraph();
    else requestAnimationFrame(fitMemoryGraph);
  },
  onResize: () => {
    requestAnimationFrame(fitMemoryGraph);
  },
});

// ---------- ST rework (Fix 4): the separate "Character" panel is GONE — it
// was merged into the Agents panel below (one tab manages characters AND
// sampling presets: create/edit/delete/import/export).

// ---------- MCP servers panel (dockable, read-only status) ----------
// Lists every MCP server the app knows about: the internal host (the app's
// own MCP server on 127.0.0.1) and the external stdio servers from
// config.json. Each row shows a status dot (green connected / red error /
// gray not started), name, kind badge, transport summary, and tool count;
// clicking a row expands it to show the tool list (with descriptions) and
// any error message. Data comes from the mcp:status IPC (read-only — no
// connection logic is touched). While the panel is active it polls every
// 5s; the interval stops when the panel is deactivated.
let mcpPanelListEl = null;      // the scrollable server list
let mcpPanelHintEl = null;      // the internal-server URL + masked-token hint
let mcpPanelRefreshBtn = null;  // the Refresh button
let mcpPanelTimer = null;       // the 5s poll interval (null when inactive)
let mcpPanelRefreshing = false; // true while a status fetch is in flight
const MCP_POLL_MS = 5000;
// Item 1: the server rows are REBUILT on every poll (renderMcpPanel wipes the
// list), which used to collapse any row the user had expanded. Track the
// expanded server names across re-renders and re-apply them after each build,
// so an expanded "assistant (internal)" / memory row stays open while it is
// being read.
const mcpExpandedServers = new Set();
const mcpExpandedScrollTop = new Map(); // server name → .mcp-tools scrollTop
/** Remember which rows are open (and their tool-list scroll) before the wipe. */
function captureMcpExpanded() {
  mcpExpandedServers.clear();
  mcpExpandedScrollTop.clear();
  if (!mcpPanelListEl) return;
  for (const row of mcpPanelListEl.querySelectorAll('.mcp-server-row.open')) {
    const name = row.querySelector('.mcp-server-name')?.textContent;
    if (!name) continue;
    mcpExpandedServers.add(name);
    const tools = row.querySelector('.mcp-tools');
    if (tools && tools.scrollTop > 0) mcpExpandedScrollTop.set(name, tools.scrollTop);
  }
}
/** Re-apply the remembered expanded state to a freshly built list. */
function restoreMcpExpanded() {
  if (!mcpPanelListEl || mcpExpandedServers.size === 0) return;
  for (const row of mcpPanelListEl.querySelectorAll('.mcp-server-row')) {
    const name = row.querySelector('.mcp-server-name')?.textContent;
    if (!name || !mcpExpandedServers.has(name)) continue;
    row.classList.add('open');
    const caret = row.querySelector('.mcp-caret');
    if (caret) caret.textContent = '▾';
    const tools = row.querySelector('.mcp-tools');
    if (tools && mcpExpandedScrollTop.has(name)) {
      // The detail is visible again (.open just applied) — restore the
      // user's position inside the tool list.
      requestAnimationFrame(() => { tools.scrollTop = mcpExpandedScrollTop.get(name); });
    }
  }
}

Panels.register({
  id: 'mcp',
  title: 'MCP',
  icon: '🔌',
  defaultLocation: 'right',
  defaultSize: 380,
  content: (containerEl) => {
    buildMcpPanel(containerEl);
  },
  onActivate: () => {
    // Refresh immediately, then poll every 5s while the panel is active.
    refreshMcpPanel();
    if (!mcpPanelTimer) {
      mcpPanelTimer = setInterval(refreshMcpPanel, MCP_POLL_MS);
    }
  },
  onDeactivate: () => {
    // Stop polling while the panel is hidden.
    if (mcpPanelTimer) {
      clearInterval(mcpPanelTimer);
      mcpPanelTimer = null;
    }
  },
});

// ---------- Multi-agent (task system): Tasks panel (dockable) ----------
// Shows the shared checklist for the current chat's project: the one-line
// summary at top + the rendered checklist (task_list format). It loads on
// first show / chat change and updates LIVE on the `task-updated` UIEvent
// (emitted by the main process on every task mutation). The refs below are
// assigned inside buildTaskPanel, which runs during Panels.init() — so they
// must be declared before that call.
let taskPanelSummaryEl = null;   // the one-line progress summary
let taskPanelListEl = null;      // the scrollable checklist (monospace)
let taskPanelRefreshBtn = null;  // the Refresh button
let taskPanelLoaded = false;     // true once the first fetch has completed

Panels.register({
  id: 'tasks',
  title: 'Tasks',
  icon: '✅',
  defaultLocation: 'right',
  defaultSize: 320,
  content: (containerEl) => {
    buildTaskPanel(containerEl);
  },
  onActivate: () => {
    // Load the checklist the first time the panel is shown.
    if (!taskPanelLoaded) refreshTaskPanel();
  },
});

// ---------- Item 16 (D3): Timers panel (dockable) ----------
// Shows all pending named countdowns/reminders (the timer_* tools' data via
// the timers:list IPC). Toggled by the /timers slash command; also reachable
// from the Window/View menu. The refs below are assigned inside
// buildTimersPanel, which runs during Panels.init() — so they must be
// declared before that call.
let timersPanelListEl = null;   // the scrollable timer list (monospace)
let timersPanelRefreshBtn = null;

Panels.register({
  id: 'timers',
  title: 'Timers',
  icon: '⏰',
  defaultLocation: 'right',
  defaultSize: 280,
  // Hidden until the user opens it (/timers or the Window/View menu) — like
  // the Thinking panel, so existing layouts are not disrupted by a new tab.
  hiddenByDefault: true,
  content: (containerEl) => {
    buildTimersPanel(containerEl);
  },
  onActivate: () => {
    // Re-fetch whenever the panel is shown (remaining times change).
    refreshTimersPanel();
  },
});

// ---------- Multi-agent (agent pool): the Agents panel ----------
// Shows the AGENT POOL (agents.json): a list of pool agents (name, model,
// spawnable, preset) with a per-agent editor form (persona, model,
// allowedTools, spawnable, samplingPreset, avatar) and a sampling-presets
// editor (list of SamplingPreset with temperature/top_p/etc.). This is the
// "character tab agent-definition editing" — the user creates/edits the agent
// pool + sampling presets here. It loads on first show and re-renders after
// each save. The refs below are assigned inside buildAgentsPanel (which runs
// during Panels.init()), so they must be declared before that call.
let agentsPanelLoaded = false;      // true once the first fetch has completed
let agentsPanelAgentsEl = null;     // the scrollable character list
let agentsPanelPresetsEl = null;    // the scrollable presets list
let agentsPanelStatusEl = null;     // the transient save-status line
let agentsPanelPresetNames = [];    // current preset names (for the <select>)
let agentsPanelChars = [];          // last fetched character summaries (filter source)

Panels.register({
  id: 'agents',
  title: 'Agents',
  icon: '🤖',
  defaultLocation: 'right',
  defaultSize: 360,
  content: (containerEl) => {
    buildAgentsPanel(containerEl);
  },
  onActivate: () => {
    if (!agentsPanelLoaded) refreshAgentsPanel();
  },
});

// Build the layout now that all panels are registered. This restores any
// persisted layout (or the defaults: terminal top, chat bottom, context right,
// memory right, mcp right — the Thinking panel is hidden by default) and
// fires onActivate for the visible panels (fitting the terminal).
Panels.init();

// Reconcile the Thinking panel with the thinking-display setting: bubble mode
// hides it (also for users with an old saved layout that still contains it),
// window mode shows it. The mode itself is applied asynchronously from config
// (see setThinkingDisplayMode below), which re-runs this sync.
syncThinkingPanelVisibility();

function setActiveTab(id) {
  activeTabId = id;
  for (const [tid, t] of tabs) {
    const on = tid === id;
    t.viewEl.classList.toggle('active', on);
    t.tabEl.classList.toggle('active', on);
  }
  const t = tabs.get(id);
  if (t) {
    // Fit after the view is visible so dimensions are correct.
    requestAnimationFrame(() => {
      try {
        t.fit.fit();
        window.assistant.ptyResize(id, t.term.cols, t.term.rows);
        t.term.focus();
      } catch {
        // ignore
      }
    });
  }
}

function createTab(id, label) {
  if (tabs.has(id)) {
    setActiveTab(id);
    return;
  }

  // View container (hidden until activated).
  const viewEl = document.createElement('div');
  viewEl.className = 'terminal-view';
  viewsEl.appendChild(viewEl);

  // Tab bar entry.
  const tabEl = document.createElement('div');
  tabEl.className = 'tab';
  const labelEl = document.createElement('span');
  labelEl.className = 'tab-label';
  labelEl.textContent = label;
  const closeEl = document.createElement('button');
  closeEl.className = 'tab-close';
  closeEl.title = 'Close terminal';
  closeEl.textContent = '×';
  tabEl.appendChild(labelEl);
  tabEl.appendChild(closeEl);
  tabsEl.appendChild(tabEl);

  // xterm instance. Opened after the view is visible (see below) so it has a
  // non-zero size to measure.
  const term = new Terminal({
    cursorBlink: true,
    fontSize: 13,
    fontFamily: 'ui-monospace, "Cascadia Mono", "JetBrains Mono", Menlo, Consolas, monospace',
    theme: {
      background: '#14141f',
      foreground: '#e5e5f0',
      cursor: '#7aa2f7',
    },
    scrollback: 5000,
  });
  const fit = new FitAddonCtor();
  term.loadAddon(fit);

  tabs.set(id, { id, term, fit, viewEl, tabEl, label: labelEl, opened: false });

  tabEl.addEventListener('click', (e) => {
    if (e.target === closeEl) return;
    setActiveTab(id);
  });
  closeEl.addEventListener('click', (e) => {
    e.stopPropagation();
    closeTab(id);
  });

  // Make sure the PTY session exists in main, then activate (makes the view
  // visible) and open xterm into the now-sized container.
  window.assistant.ptyCreate(id);
  setActiveTab(id);

  const t = tabs.get(id);
  if (t && !t.opened) {
    t.opened = true;
    term.open(viewEl);
    // xterm input -> PTY
    term.onData((data) => {
      window.assistant.ptyWrite(id, data);
    });
    requestAnimationFrame(() => {
      try {
        fit.fit();
        window.assistant.ptyResize(id, term.cols, term.rows);
        term.focus();
      } catch {
        // ignore
      }
    });
  }
}

function closeTab(id) {
  const t = tabs.get(id);
  if (!t) return;
  tabs.delete(id);
  t.term.dispose();
  t.viewEl.remove();
  t.tabEl.remove();
  window.assistant.ptyKill(id);
  if (activeTabId === id) {
    const next = [...tabs.keys()][0] ?? null;
    if (next) {
      setActiveTab(next);
    } else {
      activeTabId = null;
      // No tabs left: start a fresh one so the pane is never empty.
      createTab(makeTabId(), 'shell');
    }
  }
}

// PTY output -> the matching xterm instance (live, for every session).
window.assistant.onPtyData((id, data) => {
  const t = tabs.get(id);
  if (t) t.term.write(data);
});

// A session created elsewhere (e.g. the LLM's terminal tool) -> auto-open a tab.
window.assistant.onPtySessionCreated((info) => {
  if (!tabs.has(info.id)) {
    createTab(info.id, info.id);
  }
});

// Shell exited -> mark the tab and clean it up.
window.assistant.onPtySessionExited((id) => {
  const t = tabs.get(id);
  if (t) {
    t.term.write('\r\n\x1b[90m[process exited]\x1b[0m\r\n');
    closeTab(id);
  }
});

newTabBtn.addEventListener('click', () => {
  createTab(makeTabId(), `shell ${tabCounter + 1}`);
});

// (Window-resize re-fitting is handled by the docking manager: it calls the
// terminal panel's onResize hook, which calls fitActive.)

// Initial tab.
createTab(makeTabId(), 'shell');

// ---------- Chat pane (P1.5) ----------
// The old single global chat pane is gone: every element below used to live
// here now lives in <template id="chat-pane-template"> and is resolved PER
// VIEW by ChatView.build() (chat-view.js). Only the app-level emergency banner
// remains static.

// M4: emergency-stop banner (auto-dismisses, or click to dismiss).
const emergencyBanner = document.getElementById('emergency-banner');
const emergencyDismissBtn = document.getElementById('btn-emergency-dismiss');
let emergencyTimer = null;

function showEmergencyBanner() {
  emergencyBanner.classList.remove('hidden');
  // Restart the flash animation.
  emergencyBanner.style.animation = 'none';
  void emergencyBanner.offsetWidth;
  emergencyBanner.style.animation = '';
  if (emergencyTimer) clearTimeout(emergencyTimer);
  emergencyTimer = setTimeout(hideEmergencyBanner, 6000);
}

function hideEmergencyBanner() {
  if (emergencyTimer) {
    clearTimeout(emergencyTimer);
    emergencyTimer = null;
  }
  emergencyBanner.classList.add('hidden');
}

emergencyBanner.addEventListener('click', hideEmergencyBanner);
emergencyDismissBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  hideEmergencyBanner();
});

// ---------- Chat bubbles (with timestamps) ----------

/** HH:MM timestamp for a message bubble. */
function formatTime(ts) {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/** Append a muted timestamp line to a message bubble.
 *  (The time-to-first-token measurement is still captured by the `first-token`
 *  UIEvent, but it is no longer rendered in the bubble — see the meta line.) */
function appendMeta(el, ts) {
  const meta = document.createElement('div');
  meta.className = 'msg-meta';
  const time = document.createElement('span');
  time.className = 'msg-time';
  time.textContent = formatTime(ts);
  meta.appendChild(time);
  el.appendChild(meta);
}

// ---------- Phase 4 (Subtask 5): Markdown rendering ----------
// marked (UMD) + DOMPurify (UMD) are loaded before this script (index.html).
// `breaks: true` so single newlines in chat messages become <br> (chat-like).
if (window.marked) {
  window.marked.setOptions({ gfm: true, breaks: true });
}

// Item 25 (D13): internal task ids (e.g. "t-m3abc-x7f9k2") and timer ids
// (e.g. "timer-mwdiod27-1pjb0x") are exposed to the AGENT in tool results /
// context so it can reference tasks/timers, but must NOT appear in anything
// shown to the user. Two forms are stripped for each id family:
//   REF  — a parenthesized id reference: "(id: t-…)" (HANDOFF/REPORT blocks,
//          task_list lines) or "(id t-…)" (task tool results). Applied to ALL
//          user-facing text (assistant bubbles + tool entries).
//   BARE — a bare id token. Real ids are long + dashed (t-<11+ base36>-<6+
//          base36>; timer-<9+ base36>-<4+ base36>), so the patterns require
//          that shape and will NOT eat prose like "t-shirt" / "t-9000" /
//          "timer-based". Applied to tool-result text + tool-arg summaries
//          (machine-generated, where bare ids appear).
const TASK_ID_REF_RE = /\s*\(\s*id\s*:?\s*t-[a-z0-9]+(?:-[a-z0-9]+)*\s*\)/gi;
const TASK_ID_BARE_RE = /t-[a-z0-9]{8,}(?:-[a-z0-9]+)+/g;
// Item 25-timer: timer ids. The ref form covers parenthesized id references
// ("(id: timer-…)") AND the "timer: …" link suffixes task_list renders for
// linked timers — including comma-separated multi-timer groups, which are
// consumed whole so no "(timer: , )" artifact is left behind.
const TIMER_ID_REF_RE =
  /\s*\(\s*(?:id|timer)\s*:?\s*timer-[a-z0-9]+(?:-[a-z0-9]+)*(?:\s*,\s*timer-[a-z0-9]+(?:-[a-z0-9]+)*)*\s*\)/gi;
const TIMER_ID_BARE_RE = /timer-[a-z0-9]{8,}(?:-[a-z0-9]+)+/g;
function stripTaskIdRefs(text) {
  if (typeof text !== 'string' || !text) return text;
  return text.replace(TASK_ID_REF_RE, '');
}
function stripTaskIds(text) {
  if (typeof text !== 'string' || !text) return text;
  return text.replace(TASK_ID_REF_RE, '').replace(TASK_ID_BARE_RE, '');
}
function stripTimerIdRefs(text) {
  if (typeof text !== 'string' || !text) return text;
  return text.replace(TIMER_ID_REF_RE, '');
}
function stripTimerIds(text) {
  if (typeof text !== 'string' || !text) return text;
  return text.replace(TIMER_ID_REF_RE, '').replace(TIMER_ID_BARE_RE, '');
}
// Item 25 (D13 + timer side): strip BOTH id families. Use at every user-facing
// choke point so neither task nor timer ids can reach the user.
function stripIdRefs(text) {
  if (typeof text !== 'string' || !text) return text;
  return stripTimerIdRefs(stripTaskIdRefs(text));
}
function stripIds(text) {
  if (typeof text !== 'string' || !text) return text;
  return stripTimerIds(stripTaskIds(text));
}

/** Render `rawText` as sanitized Markdown into `bodyEl` (a .msg-body div). */
function renderMarkdownInto(bodyEl, rawText) {
  if (!rawText) {
    bodyEl.innerHTML = '';
    return;
  }
  let html;
  try {
    html = window.marked.parse(rawText);
  } catch {
    html = escapeHtml(rawText); // fall back to escaped plain text
  }
  bodyEl.innerHTML = window.DOMPurify.sanitize(html);
  // A copy button on each fenced code block.
  for (const pre of bodyEl.querySelectorAll('pre')) {
    addCodeCopyButton(pre);
  }
}

/** Add a small "Copy" button to a <pre> code block (top-right corner). */
function addCodeCopyButton(pre) {
  if (pre.querySelector('.code-copy')) return;
  const btn = document.createElement('button');
  btn.className = 'code-copy';
  btn.textContent = 'Copy';
  btn.title = 'Copy code to clipboard';
  btn.addEventListener('click', async () => {
    const code = pre.querySelector('code');
    try {
      await navigator.clipboard.writeText(code ? code.innerText : pre.innerText);
      btn.textContent = 'Copied';
      setTimeout(() => (btn.textContent = 'Copy'), 1500);
    } catch {
      btn.textContent = 'Failed';
      setTimeout(() => (btn.textContent = 'Copy'), 1500);
    }
  });
  pre.appendChild(btn);
}

// P1.5: the streaming assistant bubble + throttled re-render are PER-CHAT now
// (ChatView._scheduleStreamRender/_finalizeStream in chat-view.js).

// P1.5: the in-chat thinking BUBBLE + segment state are PER-CHAT now
// (ChatView._ensureThinkingBubble/_appendThinkingDelta/… in chat-view.js).
// What remains here is only the dockable "Thinking" WINDOW panel, which shows
// the ACTIVE chat's stream (the thinkingByChat snapshot map above).

/** Render the Thinking panel's body (window mode) or its note (bubble mode).
 * P1.5: reads the ACTIVE chat's snapshot from thinkingByChat (pushed by each
 * ChatView via onThinkingState). The whole panel is hidden when there is no
 * thinking content (empty state), so the "Thinking" header never shows
 * with nothing behind it. */
function renderThinkingPanel() {
  if (!thinkingPanelBody && !thinkingPanelNote) return;
  const st = activeThinkingState();
  const hasContent = st.text.length > 0 || st.streaming;
  if (thinkingPanelEl) {
    thinkingPanelEl.classList.toggle('thinking-panel-empty', !hasContent);
  }
  if (!hasContent) return;
  if (thinkingDisplayMode === 'window') {
    if (thinkingPanelNote) thinkingPanelNote.classList.add('hidden');
    if (thinkingPanelBody) {
      // Item 25 (D13 + timer side): the Thinking window shows model text to
      // the user — strip any internal task/timer ids.
      thinkingPanelBody.textContent = st.text ? stripIdRefs(st.text) : '(no thinking yet this turn)';
      thinkingPanelBody.classList.toggle('streaming', st.streaming);
      // Follow-the-stream on every update (fires from onThinkingState per
      // throttled render tick): re-assert the bottom while the user is within
      // ~40px of it; a user who scrolled up is left alone until they return.
      if (thinkingPanelBody.scrollHeight - thinkingPanelBody.scrollTop - thinkingPanelBody.clientHeight <= 40) {
        thinkingPanelBody.scrollTop = thinkingPanelBody.scrollHeight;
      }
    }
  } else {
    if (thinkingPanelBody) thinkingPanelBody.classList.add('hidden');
    if (thinkingPanelNote) thinkingPanelNote.classList.remove('hidden');
  }
}

/** Build the Thinking panel's DOM (called once during Panels.init()). */
function buildThinkingPanel(containerEl) {
  containerEl.classList.add('thinking-panel');
  thinkingPanelEl = containerEl;
  const header = document.createElement('div');
  header.className = 'thinking-panel-header';
  header.textContent = 'Thinking';
  containerEl.appendChild(header);
  const note = document.createElement('div');
  note.className = 'thinking-panel-note';
  note.textContent = 'Thinking display is set to bubble mode.';
  containerEl.appendChild(note);
  const body = document.createElement('div');
  body.className = 'thinking-panel-body';
  containerEl.appendChild(body);
  thinkingPanelNote = note;
  thinkingPanelBody = body;
  renderThinkingPanel();
}

/**
 * Show or hide the dockable Thinking panel to match the display mode:
 * 'bubble' -> hidden (thinking renders as the in-chat bubble), 'window' ->
 * visible. No-op when the panel is already in the right state.
 */
function syncThinkingPanelVisibility() {
  if (!window.Panels || typeof window.Panels.isVisible !== 'function') return;
  if (thinkingDisplayMode === 'window') {
    if (!window.Panels.isVisible('thinking')) window.Panels.show('thinking');
  } else {
    if (window.Panels.isVisible('thinking')) window.Panels.hide('thinking');
  }
}

/**
 * Apply a thinking-display mode ('bubble' | 'window') at runtime. Updates the
 * panel content (live stream vs. note) and shows/hides the dockable Thinking
 * panel to match. Bubbles are only created in bubble mode, so switching to
 * window mode simply stops creating new ones.
 */
function setThinkingDisplayMode(mode) {
  thinkingDisplayMode = mode === 'window' ? 'window' : 'bubble';
  renderThinkingPanel();
  syncThinkingPanelVisibility();
}

// ---------- Profile pictures (avatars) ----------
// Data URLs (or '' = unset), loaded from config (ui.avatarUser /
// ui.avatarAssistant) at startup and edited in the Character panel.
// `personaName` feeds the assistant's fallback avatar (first letter of the
// card's name; 🤖 when no name is known).
let avatarUser = '';
let avatarAssistant = '';
let personaName = '';
// ST-style rework: chat-view.js reads the legacy persona name as the
// pre-migration fallback label for the character selector.
window.personaName = '';

/**
 * Build the avatar element for a chat bubble: a small rounded image when an
 * avatar is set, otherwise a colored-circle fallback (👤 for the user; the
 * first letter of the persona name, or 🤖, for the assistant).
 */
function makeAvatarEl(role) {
  const url = role === 'user' ? avatarUser : avatarAssistant;
  const av = document.createElement('div');
  av.className = `msg-avatar ${role}`;
  if (url) {
    const img = document.createElement('img');
    img.src = url;
    img.alt = role === 'user' ? 'User avatar' : 'Assistant avatar';
    av.appendChild(img);
  } else {
    av.classList.add('fallback');
    av.textContent =
      role === 'user' ? '👤' : personaName ? personaName.trim()[0].toUpperCase() : '🤖';
  }
  return av;
}

/**
 * (Re)apply avatars to every user/assistant bubble already in the chat.
 * Called when an avatar is set/cleared and when the persona name changes, so
 * existing bubbles update without a reload.
 */
function refreshChatAvatars() {
  // P1.5: the bubbles are per-view now — re-apply in every open chat view.
  for (const entry of chatViews.values()) entry.view.refreshAvatars();
}

// P1.5: addMessage / addSystemNotice / addPassNotice are PER-CHAT now — each
// ChatView has its own _addUserMessage/_addAssistantMessage/_addSystemNotice/
// _addPassNotice (chat-view.js), appending into its OWN messagesEl.

// P1.5: the per-chat in-flight runningTools map + startToolEntry/addToolMessage
// live in ChatView (chat-view.js), keyed per view.

/** a short, human-readable summary of a tool call's arguments. */
function summarizeToolArgs(args) {
  if (args == null) return '';
  let s = typeof args === 'string' ? args : JSON.stringify(args);
  // Item 25 (D13 + timer side): internal task ids in the args (task_done(id:
  // t-…), …) and timer ids (timer_cancel(id: timer-…)) are agent-facing —
  // strip both from this user-visible summary.
  s = stripIds(s);
  if (s.length > 80) s = s.slice(0, 77) + '…';
  return s;
}

// Phase 6: friendly status labels for tool calls. When a tool
// starts, the chat entry + status bar show a human-readable label instead of
// the raw "Running tool: <name>" (the raw name stays visible as a subtitle in
// the entry, so power users can still tell what's running). `name` is
// substituted with the file/skill/chat name derived from the tool args when
// present. Unknown tools fall back to "Working…".
const TOOL_STATUS = {
  terminal: 'Running command…',
  screenshot: 'Looking at the screen…',
  mouse: 'Moving mouse…',
  read_chat: 'Reading chat…',
  list_chats: 'Listing chats…',
  load_skill: 'Loading skill…',
  list_skills: 'Listing skills…',
  create_skill: 'Creating skill…',
  modify_skill: 'Modifying skill…',
  delete_skill: 'Deleting skill…',
  list_context: 'Listing context…',
  unload_attachment: 'Unloading attachment…',
  reload_attachment: 'Reloading attachment…',
  start_new_chat: 'Starting a new chat…',
  time: 'Checking the time…',
  setup: 'Running setup…',
  // Multi-agent (task system): the shared checklist tools.
  task_add: 'Adding a task…',
  task_done: 'Marking a task done…',
  task_undone: 'Reverting a task…',
  task_edit: 'Editing a task…',
  task_move: 'Reordering a task…',
  task_del: 'Deleting a task…',
  task_list: 'Showing the task list…',
  task_summary: 'Summarizing tasks…',
  task_clear: 'Clearing the task list…', // item 31
};

/**
 * Phase 6: a friendly status label for a tool call. Derives a
 * file/skill/chat name from the args when the label has a `name` placeholder.
 * Unknown tools get the "Working…" default.
 */
function toolStatusLabel(toolName, args) {
  const base = TOOL_STATUS[toolName] ?? 'Working…';
  if (!base.includes('name')) return base;
  const name =
    (args && (args.path || args.file || args.id || args.name)) || '';
  return base.replace('name', name ? ` ${name}` : '');
}

// P1.5: startToolEntry is PER-CHAT now (ChatView._startToolEntry).
/**
 * append a tool result to an entry, truncated + expandable. Long
 * text results are collapsed to a few lines with a "show more" toggle; image
 * results are shown in full (they can't be meaningfully truncated).
 */
function appendToolResult(el, result) {
  const wrap = document.createElement('div');
  wrap.className = 'tool-result';
  const hasImage = Array.isArray(result.content) &&
    result.content.some((p) => p && p.type === 'image_url');
  const isLongText = typeof result.content === 'string' && result.content.length > 200;
  const collapsible = !hasImage && isLongText;
  if (collapsible) wrap.classList.add('collapsed');
  appendToolContent(wrap, result.content);
  el.appendChild(wrap);
  if (collapsible) {
    const toggle = document.createElement('span');
    toggle.className = 'tool-result-toggle';
    toggle.textContent = '▸ show more';
    toggle.addEventListener('click', () => {
      const expanded = wrap.classList.toggle('expanded');
      wrap.classList.toggle('collapsed', !expanded);
      toggle.textContent = expanded ? '▾ show less' : '▸ show more';
    });
    el.appendChild(toggle);
  }
}

// P1.5: addToolMessage is PER-CHAT now (ChatView._addToolMessage).
/**
 * Multi-agent (task system): true when a tool-result string is a rendered
 * task checklist (task_list output). Checklist lines look like
 * "[ ] 1. Title" / "[x] 1.1 Sub" (2-space indents, a status glyph, then a
 * number). Used to render the result in a monospace <pre> so the indentation
 * and glyphs line up readably in the chat.
 */
function isTaskChecklistText(text) {
  if (typeof text !== 'string') return false;
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return false;
  const checklistLine = /^\[[ x~!]\]\s+\d+(\.\d+)*\.\s+\S/;
  const matches = lines.filter((l) => checklistLine.test(l)).length;
  // At least one checklist line, and the majority of lines are checklist
  // lines (avoids mis-detecting prose that merely mentions a task).
  return matches > 0 && matches >= Math.ceil(lines.length / 2);
}

/**
 * Phase 4 (Subtask 5): render a tool result's content. Strings stay monospace
 * plain text; a ContentPart[] renders image_url parts as clickable thumbnails
 * (lightbox) and text parts as plain text (never Markdown).
 */
function appendToolContent(el, content) {
  if (typeof content === 'string') {
    // Item 25 (D13 + timer side): strip internal task AND timer ids from the
    // user-facing result.
    const text = stripIds(content);
    // Multi-agent (task system): a task_list result is a rendered checklist
    // (lines like "[ ] 1. Title", 2-space indents). Render it in a monospace
    // <pre> so the indentation + glyphs line up readably in the chat.
    if (isTaskChecklistText(text)) {
      const pre = document.createElement('pre');
      pre.className = 'task-checklist';
      pre.textContent = text;
      el.appendChild(pre);
      return;
    }
    el.appendChild(document.createTextNode(text));
    return;
  }
  if (Array.isArray(content)) {
    for (const part of content) {
      if (part && part.type === 'image_url' && part.image_url && part.image_url.url) {
        const img = document.createElement('img');
        img.className = 'tool-image';
        img.src = part.image_url.url;
        img.alt = 'image';
        img.addEventListener('click', () => openLightbox(part.image_url.url));
        el.appendChild(img);
      } else if (part && part.type === 'text' && typeof part.text === 'string') {
        // Item 25 (D13 + timer side): strip internal task AND timer ids.
        el.appendChild(document.createTextNode(stripIds(part.text)));
      }
    }
    return;
  }
  el.appendChild(document.createTextNode(stripIds(JSON.stringify(content))));
}

// Phase 0: permission kinds the UI knows how to label. Unknown kinds fall back
// to a generic label (forward-compatible with future PermissionKind values).
const PERMISSION_KIND_LABELS = {
  'tool': 'Tool call',
  'chat-access': 'Chat access',
  'skill-write': 'Skill write',
  'new-chat': 'New chat',
  'attachment': 'Attachment',
  'autonomous': 'Autonomous',
  'setup': 'Setup',
  'new-agent': 'New agent', // item 3 (D11): agent_create — always per-creation, no "always"
  // ST rework (C.1): the self-gated character_* tools.
  'join-chat': 'Join chat',       // character_add — pull a character into this chat
  'leave-chat': 'Leave chat',     // character_remove — remove a character from this chat
  'set-main': 'Set main character', // character_set_main — switch this chat's main
};

// P1.5: the approval banner (showApproval/hideApproval/respond) and the whole
// busy-state flow (status bar, elapsed timer, busy prompt, queue indicator +
// list) are PER-CHAT now — each ChatView has its own banner/busy/queue DOM +
// state (chat-view.js). Only the shared formatElapsed helper remains here.

/** Format elapsed ms as "12s" or "1m 05s". */
function formatElapsed(ms) {
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

// P1.5: the single global onUIEvent switch is gone. The ROUTER (routeUIEvent,
// top of this file) dispatches every chat-scoped event to its owning ChatView
// (handleEvent in chat-view.js) and handles the app-level events itself.
window.assistant.onUIEvent(routeUIEvent);

// P1.5: a task finished — refresh the Chats list if visible (titles/order may
// have changed), and stamp the just-committed bubbles with their message ids
// so they become editable/deletable (per-view, via the read-only chat:get).
window.assistant.onUIEvent((e) => {
  if (e.type !== 'task-done' || !e.chatId) return;
  refreshChatList();
  const view = getChatView(e.chatId);
  if (!view || !view.messagesEl) return;
  void window.assistant
    .chatGet(view.chatId)
    .then((p) => {
      reconcileMessageIds(view, p?.chat ?? null);
    })
    .catch(() => {});
});
// Terminal approval rework (spec §6): pending-approvals badge system.
// Listens for approval-pending events (new deferred requests) and
// approval-pending-resolved events (requests answered/expired), and renders
// badges in the chat list with four buttons (Allow, Deny, Always, Never).
const pendingApprovals = new Map(); // chatId -> PendingApprovalInfo[]

/** Load existing pending approvals on startup (they survive restart). */
async function loadPendingApprovals() {
  try {
    const items = await window.assistant.pendingApprovalsList();
    pendingApprovals.clear();
    for (const item of items) {
      if (!pendingApprovals.has(item.chatId)) {
        pendingApprovals.set(item.chatId, []);
      }
      pendingApprovals.get(item.chatId).push(item);
    }
    refreshChatList();
  } catch (e) {
    console.warn('[pending-approvals] could not load:', e);
  }
}

/** Render the pending-approvals badge for a chat (called from renderChatList). */
function renderPendingApprovalsBadge(chatId, containerEl) {
  const items = pendingApprovals.get(chatId);
  if (!items || items.length === 0) return;

  const badge = document.createElement('div');
  badge.className = 'chat-list-pending-badge';

  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'chat-list-pending-row';

    // Command + cwd.
    const cmdEl = document.createElement('div');
    cmdEl.className = 'chat-list-pending-command';
    cmdEl.textContent = item.command || '(unknown command)';
    row.appendChild(cmdEl);

    if (item.cwd) {
      const cwdEl = document.createElement('div');
      cwdEl.className = 'chat-list-pending-cwd';
      cwdEl.textContent = `cwd: ${item.cwd}`;
      row.appendChild(cwdEl);
    }

    // Four buttons.
    const buttons = document.createElement('div');
    buttons.className = 'chat-list-pending-buttons';

    const allowBtn = document.createElement('button');
    allowBtn.textContent = 'Allow';
    allowBtn.title = 'Approve and wake the chat';
    allowBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await window.assistant.pendingApprovalsResolve(item.id, 'allow');
    });
    buttons.appendChild(allowBtn);

    const denyBtn = document.createElement('button');
    denyBtn.textContent = 'Deny';
    denyBtn.title = 'Refuse and wake the chat';
    denyBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await window.assistant.pendingApprovalsResolve(item.id, 'deny');
    });
    buttons.appendChild(denyBtn);

    const alwaysBtn = document.createElement('button');
    alwaysBtn.textContent = 'Always';
    alwaysBtn.title = 'Save proposed rules + approve';
    alwaysBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      // For deferred requests, Always saves the proposed rules (all checked by default).
      const ruleIndices = (item.proposedRules || []).map((_, i) => i);
      await window.assistant.pendingApprovalsResolve(item.id, 'always', { ruleIndices });
    });
    buttons.appendChild(alwaysBtn);

    const neverBtn = document.createElement('button');
    neverBtn.textContent = 'Never';
    neverBtn.title = 'Save proposed rules + refuse';
    neverBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      // For deferred requests, Never saves the proposed rules (all checked by default).
      const ruleIndices = (item.proposedRules || []).map((_, i) => i);
      await window.assistant.pendingApprovalsResolve(item.id, 'never', { ruleIndices });
    });
    buttons.appendChild(neverBtn);

    row.appendChild(buttons);
    badge.appendChild(row);
  }

  containerEl.appendChild(badge);
}

// Listen for new pending approvals + resolutions.
window.assistant.onUIEvent((e) => {
  if (e.type === 'approval-pending') {
    // A new deferred request was created.
    if (!pendingApprovals.has(e.chatId)) {
      pendingApprovals.set(e.chatId, []);
    }
    pendingApprovals.get(e.chatId).push(e.request);
    refreshChatList();
  } else if (e.type === 'approval-pending-resolved') {
    // A pending request was resolved (answered or expired).
    const items = pendingApprovals.get(e.chatId);
    if (items) {
      const idx = items.findIndex((i) => i.id === e.id);
      if (idx !== -1) {
        items.splice(idx, 1);
      }
      if (items.length === 0) {
        pendingApprovals.delete(e.chatId);
      }
    }
    refreshChatList();
  }
});

// Load pending approvals on startup.
loadPendingApprovals();


// P1.5: send() + the input/stop/approval button wiring are PER-CHAT now —
// each ChatView wires its own send/stop (@-menu keys, Enter-to-send) and
// approval buttons in _wire() (chat-view.js), calling runTask/interrupt with
// its own chatId.

// ---------- Phase 4 (Subtask 5): image lightbox ----------
// Clicking a chat image thumbnail opens it full-size in this overlay.
const lightbox = document.getElementById('lightbox');
const lightboxImg = document.getElementById('lightbox-img');

function openLightbox(url) {
  lightboxImg.src = url;
  lightbox.classList.remove('hidden');
}

function closeLightbox() {
  lightbox.classList.add('hidden');
  lightboxImg.src = '';
}

lightbox.addEventListener('click', closeLightbox);
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && !lightbox.classList.contains('hidden')) closeLightbox();
});

// P1.5: chat links open in the system browser — wired PER VIEW in
// ChatView._wire() (each clone's messagesEl).

// P1.5: attachment chips, drag & drop, and @-reference autocomplete are
// PER-CHAT now — each ChatView wires its own clone's elements in _wire()
// (see chat-view.js). Kept here: fileToDataUrl (used by ChatView._onPaste)
// and the window-level drag guards below.

/** Read a File/Blob as a data URL (for clipboard images). */
function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

// Prevent the window from navigating away when a file is dropped outside
// the chat pane (e.g. on the terminal pane or the title bar).
window.addEventListener('dragover', (ev) => ev.preventDefault());
window.addEventListener('drop', (ev) => ev.preventDefault());


// ---------- M8: character card persona (name only) ----------
// The main process loads the character card once at startup. It may push the
// persona before the renderer is ready (onPersona) or the renderer may query
// it after load (getPersona) — apply it at most once. The name feeds the
// window title + fallback avatar; no greeting is ever auto-injected.
let personaApplied = false;

function applyPersona(p) {
  if (!p || personaApplied) return;
  personaApplied = true;
  if (p.name) {
    document.title = `Assistant — ${p.name}`;
    // The persona name feeds the assistant's fallback avatar (first letter)
    // + the character selector's pre-migration fallback label.
    personaName = p.name;
    window.personaName = p.name;
    refreshChatAvatars();
  }
}
window.assistant.onPersona(applyPersona);
window.assistant.getPersona().then(applyPersona).catch(() => {
  // No persona (no card configured) — nothing to show.
});

// ---------- Phase 3: native menu → renderer (panel show/hide + reset layout) ----------
// The Window/View menu (menu.ts) sends these. A toggle hides a visible panel
// or shows a hidden one (Panels.hide/show in the docking engine). The docking
// engine reports the new visibility back to main (panel:visibility), which
// updates the Window menu's checkmarks. Reset-layout restores the default tree.
window.assistant.onPanelToggle((panelId) => {
  try {
    if (window.Panels && typeof window.Panels.isVisible === 'function') {
      if (window.Panels.isVisible(panelId)) {
        window.Panels.hide(panelId);
      } else {
        window.Panels.show(panelId);
      }
    }
  } catch (e) {
    console.warn('[menu] panel toggle failed for', panelId, e);
  }
});
window.assistant.onPanelResetLayout(() => {
  try {
    if (window.Panels && typeof window.Panels.resetLayout === 'function') {
      window.Panels.resetLayout();
    }
  } catch (e) {
    console.warn('[menu] reset layout failed', e);
  }
});

// ---------- M9: Wayland setup view ----------
// An overlay listing the results of runSetupChecks (main process). Each row:
// status icon + label + detail, and (when there is a fix) a code-styled
// command with a copy button and a "run in terminal" button (opens a new PTY
// tab and runs the command there — sudo prompts for the password in the tab).

const setupOverlay = document.getElementById('setup-overlay');
const setupList = document.getElementById('setup-list');
const setupSummary = document.getElementById('setup-summary');
const btnSetup = document.getElementById('btn-setup');
const btnSetupClose = document.getElementById('btn-setup-close');
const btnSetupRerun = document.getElementById('btn-setup-rerun');

const STATUS_ICON = { ok: '✓', warn: '⚠', fail: '✗' };

function escapeHtml(s) {
  const d = document.createElement('div');
  d.textContent = s;
  return d.innerHTML;
}

function renderSetupReport(report) {
  setupList.innerHTML = '';
  for (const c of report.checks) {
    const row = document.createElement('div');
    row.className = `setup-row ${c.status}`;

    const icon = document.createElement('span');
    icon.className = 'setup-icon';
    icon.textContent = STATUS_ICON[c.status] ?? '?';
    row.appendChild(icon);

    const body = document.createElement('div');
    body.className = 'setup-body';

    const label = document.createElement('div');
    label.className = 'setup-label';
    label.textContent = c.label;
    body.appendChild(label);

    const detail = document.createElement('div');
    detail.className = 'setup-detail';
    detail.textContent = c.detail;
    body.appendChild(detail);

    if (c.fix) {
      const fix = document.createElement('div');
      fix.className = 'setup-fix';

      const code = document.createElement('code');
      code.textContent = c.fix;
      fix.appendChild(code);

      const copyBtn = document.createElement('button');
      copyBtn.textContent = 'Copy';
      copyBtn.title = 'Copy command to clipboard';
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(c.fix);
          copyBtn.textContent = 'Copied';
          setTimeout(() => (copyBtn.textContent = 'Copy'), 1500);
        } catch {
          copyBtn.textContent = 'Failed';
          setTimeout(() => (copyBtn.textContent = 'Copy'), 1500);
        }
      });
      fix.appendChild(copyBtn);

      const runBtn = document.createElement('button');
      runBtn.textContent = 'Run in terminal';
      runBtn.title = 'Open a new terminal tab and run this command there';
      runBtn.addEventListener('click', () => {
        window.assistant.setupOpenTerminal(c.fix).catch(() => {
          // If the PTY fails to open, the user can still copy the command.
        });
      });
      fix.appendChild(runBtn);

      body.appendChild(fix);
    }

    row.appendChild(body);
    setupList.appendChild(row);
  }

  // Summary line.
  const ok = report.checks.filter((c) => c.status === 'ok').length;
  const warn = report.checks.filter((c) => c.status === 'warn').length;
  const fail = report.checks.filter((c) => c.status === 'fail').length;
  setupSummary.className = report.anyFail ? 'fail' : warn ? 'warn' : 'ok';
  setupSummary.textContent =
    `${ok} ok · ${warn} warning${warn === 1 ? '' : 's'} · ${fail} failing` +
    (report.allOk ? ' — everything is ready.' : '');
}

async function refreshSetup() {
  try {
    const report = await window.assistant.setupCheck();
    renderSetupReport(report);
  } catch (e) {
    setupSummary.className = 'fail';
    setupSummary.textContent = `Setup check failed: ${e?.message ?? e}`;
  }
}

function openSetup() {
  setupOverlay.classList.remove('hidden');
  void refreshSetup();
}

function closeSetup() {
  if (setupOverlay.classList.contains('hidden')) return;
  setupOverlay.classList.add('hidden');
  // First-run nag: once the user closes the setup view, write the marker so
  // it does not open again on the next launch.
  window.assistant.setupMarkDone().catch(() => {});
}

btnSetup.addEventListener('click', openSetup);
btnSetupClose.addEventListener('click', closeSetup);
btnSetupRerun.addEventListener('click', () => void refreshSetup());
// Click on the backdrop (not the panel) also closes it.
setupOverlay.addEventListener('click', (e) => {
  if (e.target === setupOverlay) closeSetup();
});

// Phase 8: first-run handling moved to the setup wizard below —
// the `setup:first-run` event (pushed by main on first launch, or sent by
// Settings → Setup "Re-open setup wizard") now opens the WIZARD, not the
// old setup view. The old setup view remains reachable via the ⚙ button
// (btnSetup → openSetup) for re-checks.

// ---------- Phase 8: first-run setup wizard + guided tour ----------
// The wizard walks through the auxiliary features (mouse/uinput, TTS, STT),
// shows each one's current status, and offers to run the setup (gated by the
// PermissionGate, kind 'setup') or skip. When it is closed (finish or skip),
// the first-run flag is written and a short guided tour is offered.

const wizardOverlay = document.getElementById('wizard-overlay');
const wizardSteps = document.getElementById('wizard-steps');
const wizardLog = document.getElementById('wizard-log');
const btnWizardClose = document.getElementById('btn-wizard-close');
const btnWizardVerify = document.getElementById('btn-wizard-verify');

/** The wizard's steps: which checks map to which setup target. */
const WIZARD_STEPS = [
  {
    key: 'mouse',
    label: 'Mouse control (uinput)',
    target: 'wayland',
    /** Derive a status from the setup report's checks. */
    status: (report) => {
      const ids = ['uinput-backend', 'uinput', 'ydotool', 'display-server'];
      const checks = report.checks.filter((c) => ids.includes(c.id));
      if (checks.some((c) => c.status === 'fail')) return 'fail';
      if (checks.some((c) => c.status === 'warn')) return 'warn';
      return 'ok';
    },
    detail: (report) => {
      const c = report.checks.find((x) => x.id === 'uinput-backend')
        || report.checks.find((x) => x.id === 'uinput');
      return c ? c.detail : '';
    },
  },
  {
    key: 'tts',
    label: 'Text-to-speech (TTS)',
    target: 'speech',
    status: (speech) => (speech.tts.ready ? 'ok' : 'fail'),
    detail: (speech) => `Provider: ${speech.tts.provider} — ${speech.tts.detail}`,
  },
  {
    key: 'stt',
    label: 'Speech-to-text (STT)',
    target: 'speech',
    status: (speech) => (speech.stt.ready ? 'ok' : 'fail'),
    detail: (speech) => `Provider: ${speech.stt.provider} — ${speech.stt.detail}`,
  },
];

let wizardBusy = false;
/** Wizard steps the user explicitly skipped (kept across re-renders so a
    "skipped" state is not reset to "Run setup" after another step's setup). */
const wizardSkipped = new Set();

/** Fetch the current status of every wizard step (setup report + speech). */
async function fetchWizardStatus() {
  const [report, speech] = await Promise.all([
    window.assistant.setupCheck(),
    window.assistant.speechStatus(),
  ]);
  return { report, speech };
}

/** Render the wizard's steps from the current status. */
function renderWizardSteps(status) {
  wizardSteps.innerHTML = '';
  for (const step of WIZARD_STEPS) {
    const st = step.status(step.key === 'mouse' ? status.report : status.speech);
    const row = document.createElement('div');
    row.className = `wizard-step ${st}`;
    row.dataset.key = step.key;

    const icon = document.createElement('span');
    icon.className = 'setup-icon';
    icon.textContent = STATUS_ICON[st] ?? '?';
    row.appendChild(icon);

    const body = document.createElement('div');
    body.className = 'wizard-step-body';

    const label = document.createElement('div');
    label.className = 'wizard-step-label';
    label.textContent = step.label;
    body.appendChild(label);

    const detail = document.createElement('div');
    detail.className = 'wizard-step-detail';
    detail.textContent = step.detail(step.key === 'mouse' ? status.report : status.speech);
    body.appendChild(detail);

    const actions = document.createElement('div');
    actions.className = 'wizard-step-actions';

    if (wizardSkipped.has(step.key)) {
      row.classList.remove('fail', 'warn');
      row.classList.add('skipped');
      icon.textContent = '–';
      const skipped = document.createElement('span');
      skipped.className = 'wizard-step-status';
      skipped.textContent = 'skipped (you can set this up later in Settings → Setup)';
      actions.appendChild(skipped);
    } else if (st === 'ok') {
      const done = document.createElement('span');
      done.className = 'wizard-step-status ok';
      done.textContent = '✓ ready';
      actions.appendChild(done);
    } else {
      const runBtn = document.createElement('button');
      runBtn.textContent = 'Run setup';
      runBtn.title = `Run the ${step.target} setup script (asks for permission)`;
      runBtn.addEventListener('click', () => void runWizardSetup(step, row));
      actions.appendChild(runBtn);

      const skipBtn = document.createElement('button');
      skipBtn.textContent = 'Skip';
      skipBtn.title = 'Skip this feature for now';
      skipBtn.addEventListener('click', () => {
        wizardSkipped.add(step.key);
        renderWizardSteps(status);
      });
      actions.appendChild(skipBtn);
    }

    body.appendChild(actions);
    row.appendChild(body);
    wizardSteps.appendChild(row);
  }
}

/**
 * Run a wizard step's setup: gate it through the PermissionGate (kind
 * 'setup', same gate the agent's setup tool uses), then run the script and
 * stream its output into the wizard log. Re-checks status when done.
 */
async function runWizardSetup(step, row) {
  if (wizardBusy) return;
  wizardBusy = true;

  const actions = row.querySelector('.wizard-step-actions');
  const statusEl = document.createElement('span');
  statusEl.className = 'wizard-step-status';
  statusEl.textContent = 'asking for permission…';
  actions.innerHTML = '';
  actions.appendChild(statusEl);

  // Gate: the same PermissionGate the agent uses (kind 'setup'). A
  // remembered 'always' (per target) resolves with no prompt.
  const req = {
    id: `setup-wizard-${step.target}-${Date.now().toString(36)}`,
    kind: 'setup',
    summary: `Run ${step.target === 'wayland' ? 'Wayland (mouse + screenshot)' : 'Speech (STT + TTS)'} setup`,
    detail:
      step.target === 'wayland'
        ? 'Installs the Wayland toolchain (grim, ydotool, python3-gi, xdg-desktop-portal on GNOME/KDE), a persistent udev rule for /dev/uinput, adds you to the "input" group, and verifies mouse control. Requires sudo (it will prompt for your password in the terminal).'
        : 'Installs local speech tooling: whisper.cpp (STT) + the ggml-base.en model, and piper (TTS) + the en_US-lessac voice. Models are downloaded into the app\'s speech-models directory. No sudo required.',
    agentId: 'main',
    rememberKey: `setup:${step.target}`,
  };
  let decision;
  try {
    decision = await window.assistant.setupRequestApproval(req);
  } catch (e) {
    statusEl.textContent = `permission request failed: ${e?.message ?? e}`;
    statusEl.classList.add('fail');
    wizardBusy = false;
    return;
  }
  if (decision === 'deny') {
    statusEl.textContent = 'denied — you can run this later from Settings → Setup';
    statusEl.classList.add('fail');
    wizardBusy = false;
    return;
  }

  // Run the script, streaming output into the log.
  statusEl.textContent = 'running setup…';
  wizardLog.classList.remove('hidden');
  wizardLog.textContent = '';
  let tail = '';
  try {
    const result = await window.assistant.setupRun(step.target, 'install');
    tail = (result.output || '').slice(-1500);
    wizardLog.textContent = tail;
    if (result.status === 'pass') {
      statusEl.textContent = `done — ${result.summary}`;
      statusEl.classList.add('ok');
    } else if (result.status === 'needs-sudo') {
      // The script needs a sudo password but the app process has no terminal
      // to prompt in. Offer to run it in a terminal tab (sudo prompts there).
      statusEl.textContent = 'needs a sudo password — run it in a terminal tab?';
      statusEl.classList.add('fail');
      const termBtn = document.createElement('button');
      termBtn.textContent = 'Run in terminal';
      termBtn.title = 'Open a new terminal tab and run the setup script there (sudo will prompt for your password)';
      termBtn.addEventListener('click', () => {
        window.assistant.setupOpenTerminal(`bash ${result.script} --install`).catch(() => {});
      });
      actions.appendChild(termBtn);
    } else {
      statusEl.textContent = `${result.status} — ${result.summary}`;
      statusEl.classList.add('fail');
    }
  } catch (e) {
    statusEl.textContent = `setup failed: ${e?.message ?? e}`;
    statusEl.classList.add('fail');
  }
  wizardBusy = false;

  // Re-check all steps so the newly-installed features show as ready.
  try {
    const status = await fetchWizardStatus();
    renderWizardSteps(status);
  } catch {
    /* keep the current rendering */
  }
}

/** Open the wizard (first run). */
async function openWizard() {
  wizardOverlay.classList.remove('hidden');
  wizardLog.classList.add('hidden');
  wizardSteps.innerHTML =
    '<div class="wizard-step"><div class="wizard-step-body"><div class="wizard-step-detail">Checking status…</div></div></div>';
  try {
    const status = await fetchWizardStatus();
    renderWizardSteps(status);
  } catch (e) {
    wizardSteps.innerHTML = '';
    const row = document.createElement('div');
    row.className = 'wizard-step fail';
    row.innerHTML = `<div class="wizard-step-body"><div class="wizard-step-detail">Could not check status: ${escapeHtml(String(e?.message ?? e))}</div></div>`;
    wizardSteps.appendChild(row);
  }
}

/** Close the wizard (finish or skip): write the first-run flag, offer the tour. */
function closeWizard() {
  if (wizardOverlay.classList.contains('hidden')) return;
  wizardOverlay.classList.add('hidden');
  // First-run flag: the wizard is done (completed or skipped) — never nag again.
  window.assistant.setupMarkDone().catch(() => {});
  offerTour();
}

btnWizardClose.addEventListener('click', closeWizard);
btnWizardVerify.addEventListener('click', async () => {
  try {
    const status = await fetchWizardStatus();
    renderWizardSteps(status);
  } catch (e) {
    wizardLog.classList.remove('hidden');
    wizardLog.textContent = `Re-check failed: ${e?.message ?? e}`;
  }
});

// First launch: the main process pushes setup:first-run when there is no
// marker file. The wizard takes over from the old setup view on first run;
// the setup view (openSetup) is still reachable via the ⚙ button and
// Settings → Setup for re-checks.
window.assistant.onSetupFirstRun(() => {
  openWizard();
});
window.assistant
  .setupIsFirstRun()
  .then((first) => {
    if (first) openWizard();
  })
  .catch(() => {});

// ---------- Phase 8: guided tour ----------
// A short spotlight tour of the main UI: the chat, the dockable panels,
// the settings button, and the chat list. Offered once, after the first-run
// wizard completes or is skipped.

const tourOverlay = document.getElementById('tour-overlay');
const tourHighlight = document.getElementById('tour-highlight');
const tourCard = document.getElementById('tour-card');
const tourCardTitle = document.getElementById('tour-card-title');
const tourCardText = document.getElementById('tour-card-text');
const tourProgress = document.getElementById('tour-progress');
const btnTourSkip = document.getElementById('btn-tour-skip');
const btnTourPrev = document.getElementById('btn-tour-prev');
const btnTourNext = document.getElementById('btn-tour-next');

const TOUR_STEPS = [
  {
    selector: '.chat-view', // P1.5: per-chat views, not the old static pane
    title: 'Chat',
    text: 'This is where you talk to the assistant. Type a message and press Send — it can use tools (terminal, mouse, screenshots) to get things done.',
  },
  {
    selector: '#terminal-pane',
    title: 'Dockable panels',
    text: 'Panels like the terminal can be docked, tabbed, or floated. Drag a panel\'s tab to move it, or use the float/close buttons in its header. "Reset layout" in the title bar restores the default arrangement.',
  },
  {
    // Item 33: the title-bar gear button is gone — point at the title bar
    // itself (the Settings shortcut lives in the Window menu now).
    selector: '#title-bar',
    title: 'Settings',
    text: 'Open Settings from the Window menu to configure the LLM, speech, permissions, autonomous mode, and more. The Setup section re-runs the environment checks and re-opens this wizard.',
  },
  {
    selector: '#chat-list', // P1.5: the list is a panel now; no header toggle button
    title: 'Chat list',
    text: 'See and reopen past chats, or start a new one. Chats are saved automatically as you go.',
  },
];

let tourIndex = 0;

/** Position the spotlight + card for the current tour step. */
function positionTourStep() {
  const step = TOUR_STEPS[tourIndex];
  const el = document.querySelector(step.selector);
  if (!el) {
    // The element is gone (e.g. panel hidden) — center the card, no highlight.
    tourHighlight.style.display = 'none';
    tourCard.style.left = `${(window.innerWidth - 340) / 2}px`;
    tourCard.style.top = `${(window.innerHeight - 160) / 2}px`;
    return;
  }
  const r = el.getBoundingClientRect();
  tourHighlight.style.display = 'block';
  tourHighlight.style.left = `${r.left - 4}px`;
  tourHighlight.style.top = `${r.top - 4}px`;
  tourHighlight.style.width = `${r.width + 8}px`;
  tourHighlight.style.height = `${r.height + 8}px`;

  // Place the card below the element when there is room, else above.
  const cardW = 340;
  const cardH = tourCard.offsetHeight || 160;
  let left = Math.min(Math.max(8, r.left), window.innerWidth - cardW - 8);
  let top = r.bottom + 10;
  if (top + cardH > window.innerHeight - 8) {
    top = r.top - cardH - 10;
    if (top < 8) top = 8;
  }
  tourCard.style.left = `${left}px`;
  tourCard.style.top = `${top}px`;
}

function renderTourStep() {
  const step = TOUR_STEPS[tourIndex];
  tourCardTitle.textContent = step.title;
  tourCardText.textContent = step.text;
  tourProgress.textContent = `${tourIndex + 1} / ${TOUR_STEPS.length}`;
  btnTourPrev.classList.toggle('hidden', tourIndex === 0);
  btnTourNext.textContent = tourIndex === TOUR_STEPS.length - 1 ? 'Finish' : 'Next';
  positionTourStep();
}

function startTour() {
  tourIndex = 0;
  tourOverlay.classList.remove('hidden');
  renderTourStep();
}

function endTour() {
  tourOverlay.classList.add('hidden');
}

btnTourNext.addEventListener('click', () => {
  if (tourIndex < TOUR_STEPS.length - 1) {
    tourIndex += 1;
    renderTourStep();
  } else {
    endTour();
  }
});
btnTourPrev.addEventListener('click', () => {
  if (tourIndex > 0) {
    tourIndex -= 1;
    renderTourStep();
  }
});
btnTourSkip.addEventListener('click', endTour);
window.addEventListener('resize', () => {
  if (!tourOverlay.classList.contains('hidden')) positionTourStep();
});

/**
 * Offer the tour: a small centered prompt with "Take the tour" / "No thanks".
 * Called once per session, after the first-run wizard closes.
 */
let tourOfferedThisSession = false;
function offerTour() {
  if (tourOfferedThisSession) return;
  tourOfferedThisSession = true;
  const offer = document.createElement('div');
  offer.id = 'tour-offer';
  offer.style.cssText =
    'position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:140;' +
    'background:var(--panel);border:1px solid var(--border);border-radius:10px;' +
    'box-shadow:0 12px 40px rgba(0,0,0,0.5);padding:16px 18px;width:min(360px,86vw);';
  const title = document.createElement('div');
  title.style.cssText = 'font-weight:700;font-size:14px;margin-bottom:6px;';
  title.textContent = '👋 Want a quick tour of the app?';
  const text = document.createElement('div');
  text.style.cssText = 'font-size:13px;color:var(--muted);margin-bottom:12px;';
  text.textContent = 'A 4-step guided tour of the chat, panels, settings, and chat list.';
  const actions = document.createElement('div');
  actions.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;';
  const noBtn = document.createElement('button');
  noBtn.textContent = 'No thanks';
  noBtn.style.cssText = 'padding:4px 12px;font-size:12px;';
  const yesBtn = document.createElement('button');
  yesBtn.textContent = 'Take the tour';
  yesBtn.style.cssText = 'padding:4px 12px;font-size:12px;';
  noBtn.addEventListener('click', () => offer.remove());
  yesBtn.addEventListener('click', () => {
    offer.remove();
    startTour();
  });
  actions.appendChild(noBtn);
  actions.appendChild(yesBtn);
  offer.appendChild(title);
  offer.appendChild(text);
  offer.appendChild(actions);
  document.body.appendChild(offer);
}

// ---------- Phase 5 (Subtask 6): context-usage meter + context panel ----------
// P1.5: the small per-chat context meter lives in each ChatView's clone
// (ChatView._updateContextMeter). Kept here: fmtTokens / meterClass (shared)
// and the larger CONTEXT PANEL meter (ctxPanelMeter*, driven by renderContextMeter).

/** Format a token count compactly (e.g. 12345 -> "12.3k"). */
function fmtTokens(n) {
  if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
  return String(n);
}

/** Color class for a usage fraction: green < 70%, yellow 70-90%, red > 90%. */
function meterClass(frac) {
  if (frac > 0.9) return 'red';
  if (frac >= 0.7) return 'yellow';
  return 'green';
}

// --- Context panel (dockable) -------------------------------------------------

const KIND_ICON = { image: '🖼️', pdf: '📄', text: '📝' };

/** Build the context panel's DOM into `containerEl` (called once at init). */
function buildContextPanel(containerEl) {
  containerEl.classList.add('context-panel');

  // Header.
  const header = document.createElement('div');
  header.className = 'context-panel-header';
  header.textContent = '📦 Context window';
  containerEl.appendChild(header);

  // Larger usage meter.
  const meterWrap = document.createElement('div');
  meterWrap.className = 'context-panel-meter';
  const track = document.createElement('div');
  track.className = 'context-meter-track';
  ctxPanelMeterFill = document.createElement('div');
  ctxPanelMeterFill.className = 'context-meter-fill green';
  track.appendChild(ctxPanelMeterFill);
  meterWrap.appendChild(track);
  const meterRow = document.createElement('div');
  meterRow.className = 'context-panel-meter-row';
  ctxPanelMeterText = document.createElement('span');
  ctxPanelMeterText.className = 'context-panel-meter-text';
  ctxPanelMeterText.textContent = '0 / 0';
  ctxPanelMeterPct = document.createElement('span');
  ctxPanelMeterPct.className = 'context-panel-meter-pct';
  ctxPanelMeterPct.textContent = '0%';
  meterRow.appendChild(ctxPanelMeterText);
  meterRow.appendChild(ctxPanelMeterPct);
  meterWrap.appendChild(meterRow);
  containerEl.appendChild(meterWrap);

  // Item list.
  const listLabel = document.createElement('div');
  listLabel.className = 'context-panel-section';
  listLabel.textContent = 'Items in context';
  containerEl.appendChild(listLabel);
  const list = document.createElement('div');
  list.className = 'context-panel-list';
  list.id = 'context-panel-list';
  containerEl.appendChild(list);

  // Phase 2: the image auto-limit controls moved to the settings
  // window (Context section). The panel now just points there.
  const limitNote = document.createElement('div');
  limitNote.className = 'context-panel-section';
  limitNote.textContent = 'Image auto-limit: see Settings → Context.';
  containerEl.appendChild(limitNote);

  ctxPanelBuilt = true; // P1.5: CHAT_VIEW_CALLBACKS.onContextNotification refreshes it
}

/** Render the list of context items (called on activate + after deletes). */
function renderContextItems(items) {
  const list = document.getElementById('context-panel-list');
  if (!list) return;
  list.innerHTML = '';
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'context-panel-empty';
    empty.textContent = 'No items in the context yet.';
    list.appendChild(empty);
    return;
  }
  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'context-item-row' + (item.unloaded ? ' unloaded' : '');
    // a thumbnail (image / PDF page-1) when a previewUrl is present;
    // otherwise the kind icon.
    if (item.previewUrl) {
      const thumb = document.createElement('img');
      thumb.className = 'context-item-thumb';
      thumb.src = item.previewUrl;
      thumb.alt = item.name;
      thumb.title = item.name;
      thumb.addEventListener('click', () => openLightbox(item.previewUrl));
      row.appendChild(thumb);
    } else {
      const icon = document.createElement('span');
      icon.className = 'context-item-icon';
      icon.textContent = KIND_ICON[item.kind] || '📄';
      row.appendChild(icon);
    }
    const body = document.createElement('div');
    body.className = 'context-item-body';
    const name = document.createElement('div');
    name.className = 'context-item-name';
    name.textContent = item.name;
    name.title = item.name;
    body.appendChild(name);
    const meta = document.createElement('div');
    meta.className = 'context-item-meta';
    const size = item.sizeBytes ? fmtBytes(item.sizeBytes) : '';
    // show an "unloaded" tag when the model has unloaded the item.
    const unloadedTag = item.unloaded ? ' · unloaded' : '';
    meta.textContent = [item.source, size].filter(Boolean).join(' · ') + unloadedTag;
    body.appendChild(meta);
    row.appendChild(body);
    const del = document.createElement('button');
    del.className = 'context-item-remove';
    del.textContent = '✕';
    del.title = 'Remove from context';
    del.addEventListener('click', async () => {
      // Item 21: scope the removal to this chat (main falls back to the active chat).
      await window.assistant.contextRemove(item.id, activeChatId());
      refreshContextPanel();
    });
    row.appendChild(del);
    list.appendChild(row);
  }
}

/** Refresh the context panel's item list (the meter updates via events). */
function refreshContextPanel() {
  // Item 21: the panel shows the ACTIVE chat's items only — main filters the
  // global store by chat id, so deleted/other chats' context never appears.
  window.assistant
    .contextList(activeChatId())
    .then(renderContextItems)
    .catch((e) => {
      // surface the failure in the panel instead of failing silently.
      renderContextListError(e);
    });
}

/** render an error state into the context panel's item list. */
function renderContextListError(e) {
  const list = document.getElementById('context-panel-list');
  if (!list) return;
  list.innerHTML = '';
  const err = document.createElement('div');
  err.className = 'context-panel-empty error';
  err.textContent = `Failed to load context items: ${e?.message ?? e}`;
  list.appendChild(err);
}

/** Format a byte count (e.g. 1536 -> "1.5 KB"). */
function fmtBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / (1024 * 1024)).toFixed(1) + ' MB';
}

// ---------- Settings ----------
// Item 33: the title-bar gear button (#btn-settings) is REMOVED — it did not
// do anything useful, and Settings remains reachable via the Window menu
// (Cmd/Ctrl+,). The thinking-display mode is still read from config at
// startup and applied live when the settings window saves a change (see
// onConfigChanged below).

// Load the current thinking-display mode and apply it at startup.
window.assistant
  .configGet()
  .then((cfg) => {
    const mode = cfg?.ui?.thinkingDisplay === 'window' ? 'window' : 'bubble';
    setThinkingDisplayMode(mode);
  })
  .catch(() => {
    // Config unavailable — fall back to the default (bubble).
    setThinkingDisplayMode('bubble');
  });

// ---------- Memory graph panel (MCP memory server) ----------
// A dockable panel showing the assistant's long-term memories as a
// force-directed graph (cytoscape.js). Clicking a node opens an edit form
// (textarea + Save/Delete); Refresh re-fetches the graph. All data flows
// through the main process (memory:* IPC), which talks to the MCP memory
// server and reports a clear status when it is not connected.

/** Build the memory panel's DOM into `containerEl` (called once at init). */
function buildMemoryPanel(containerEl) {
  memPanelEl = containerEl;
  containerEl.classList.add('memory-panel');

  // Header: title + scope dropdown (item 36) + Refresh button.
  const header = document.createElement('div');
  header.className = 'memory-panel-header';
  const title = document.createElement('span');
  title.className = 'memory-panel-title';
  title.textContent = '🧠 Memory';
  header.appendChild(title);
  memScopeSelect = document.createElement('select');
  memScopeSelect.className = 'memory-panel-scope';
  memScopeSelect.title = 'Which memory graph to show (global or per-agent)';
  memScopeSelect.addEventListener('change', () => {
    memScope = memScopeSelect.value;
    hideMemoryEdit();
    memLoaded = false; // force a fresh fetch of the new scope
    refreshMemoryGraph();
  });
  header.appendChild(memScopeSelect);
  memRefreshBtn = document.createElement('button');
  memRefreshBtn.className = 'memory-panel-refresh';
  memRefreshBtn.textContent = '↻ Refresh';
  memRefreshBtn.title = 'Re-fetch the memory graph';
  memRefreshBtn.addEventListener('click', () => refreshMemoryGraph());
  header.appendChild(memRefreshBtn);
  containerEl.appendChild(header);

  // Status line: node/edge counts, truncation note, or an error message.
  memStatusEl = document.createElement('div');
  memStatusEl.className = 'memory-panel-status';
  memStatusEl.textContent = 'Loading…';
  containerEl.appendChild(memStatusEl);

  // Graph canvas (cytoscape mounts here).
  memGraphEl = document.createElement('div');
  memGraphEl.className = 'memory-panel-graph';
  containerEl.appendChild(memGraphEl);

  // Edit form (hidden until a node is clicked).
  memEditEl = document.createElement('div');
  memEditEl.className = 'memory-panel-edit hidden';
  memEditNameEl = document.createElement('div');
  memEditNameEl.className = 'memory-panel-edit-name';
  memEditTextEl = document.createElement('textarea');
  memEditTextEl.className = 'memory-panel-edit-text';
  memEditTextEl.rows = 6;
  memEditTextEl.placeholder = 'Memory text…';
  memEditStatusEl = document.createElement('div');
  memEditStatusEl.className = 'memory-panel-edit-status';
  const btnRow = document.createElement('div');
  btnRow.className = 'memory-panel-edit-actions';
  memEditSaveBtn = document.createElement('button');
  memEditSaveBtn.textContent = 'Save';
  memEditSaveBtn.addEventListener('click', saveMemoryEdit);
  memEditDeleteBtn = document.createElement('button');
  memEditDeleteBtn.className = 'danger';
  memEditDeleteBtn.textContent = 'Delete';
  memEditDeleteBtn.addEventListener('click', deleteMemoryEdit);
  btnRow.appendChild(memEditSaveBtn);
  btnRow.appendChild(memEditDeleteBtn);
  memEditEl.appendChild(memEditNameEl);
  memEditEl.appendChild(memEditTextEl);
  memEditEl.appendChild(memEditStatusEl);
  memEditEl.appendChild(btnRow);
  containerEl.appendChild(memEditEl);

  // Item 20: the graph must follow the panel's shape/size. The docking
  // manager fires onResize for divider drags / float resizes / window
  // resizes, but a ResizeObserver on the graph container catches EVERY size
  // change (including the edit form opening/closing, which shrinks the
  // graph area, and any layout change the onResize hook misses). Cytoscape
  // re-fits its canvas to the container on resize().
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => {
      requestAnimationFrame(fitMemoryGraph);
    }).observe(memGraphEl);
  }

  // Item 36: populate the scope dropdown ('global' + every agent in the pool).
  refreshMemoryScopes();
}

/** Item 36: fill the memory panel's scope dropdown (keeps the current choice). */
async function refreshMemoryScopes() {
  if (!memScopeSelect) return;
  let scopes = ['global'];
  try {
    const s = await window.assistant.memoryScopes();
    if (Array.isArray(s) && s.length > 0) scopes = s;
  } catch {
    /* keep the default */
  }
  const prev = memScopeSelect.value || memScope;
  memScopeSelect.textContent = '';
  for (const scope of scopes) {
    const opt = document.createElement('option');
    opt.value = scope;
    opt.textContent = scope === 'global' ? '🌐 global' : `🤖 ${scope}`;
    memScopeSelect.appendChild(opt);
  }
  // Restore the previous selection when it is still valid, else default to global.
  memScopeSelect.value = scopes.includes(prev) ? prev : 'global';
  memScope = memScopeSelect.value;
}

/** Re-fit the cytoscape instance to its container (after layout changes). */
function fitMemoryGraph() {
  if (memCy && memGraphEl) {
    try {
      memCy.resize();
    } catch {
      // Container may be hidden/zero-sized; ignore.
    }
  }
}

/**
 * Fetch the memory graph from the main process and render it. Handles the
 * not-connected / no-tools / error states with a friendly message instead of
 * a graph.
 */
async function refreshMemoryGraph() {
  memLoaded = true;
  if (memStatusEl) memStatusEl.textContent = 'Loading…';
  let result;
  try {
    result = await window.assistant.memoryRefresh(memScope);
  } catch (e) {
    result = {
      status: 'error',
      message: `Failed to reach the memory service: ${e?.message ?? e}`,
      nodes: [],
      edges: [],
      truncated: false,
      totalNodes: 0,
      totalEdges: 0,
    };
  }
  renderMemoryGraph(result);
}

/** Render a MemoryGraphResult into the panel (graph or a status message). */
function renderMemoryGraph(result) {
  if (!memPanelEl) return;

  // Non-ok states: show a friendly message, clear any graph/edit form.
  if (result.status !== 'ok') {
    if (memCy) {
      memCy.destroy();
      memCy = null;
    }
    hideMemoryEdit();
    if (memStatusEl) {
      memStatusEl.className = 'memory-panel-status error';
      memStatusEl.textContent =
        result.status === 'not-connected'
          ? 'Memory server not connected.'
          : result.status === 'no-tools'
            ? 'Memory server has no usable list/search tools.'
            : result.message || 'Failed to load the memory graph.';
    }
    return;
  }

  // Status line: counts + truncation note.
  if (memStatusEl) {
    memStatusEl.className = 'memory-panel-status';
    const parts = [`${result.nodes.length} memories`, `${result.edges.length} relations`];
    if (result.truncated) {
      parts.push(`showing first ${result.nodes.length} of ${result.totalNodes}`);
    }
    memStatusEl.textContent = parts.join(' · ');
  }

  // Build the cytoscape element model. Node label = short title (first ~40
  // chars, already truncated by the main process); the full text is kept in
  // `data.text` for the edit form.
  const elements = [];
  for (const n of result.nodes) {
    elements.push({
      data: { id: n.id, label: n.label, type: n.type, text: n.text },
    });
  }
  for (const e of result.edges) {
    elements.push({
      data: { id: `${e.source}→${e.target}`, source: e.source, target: e.target, label: e.label },
    });
  }

  const hasCytoscape = typeof window.cytoscape === 'function';
  if (!hasCytoscape) {
    if (memStatusEl) {
      memStatusEl.className = 'memory-panel-status error';
      memStatusEl.textContent = 'cytoscape.js failed to load — cannot render the graph.';
    }
    return;
  }

  // Rebuild the instance (simplest correct path for a full re-fetch).
  if (memCy) {
    memCy.destroy();
    memCy = null;
  }
  memCy = window.cytoscape({
    container: memGraphEl,
    elements,
    style: [
      {
        selector: 'node',
        style: {
          'background-color': '#7aa2f7',
          label: 'data(label)',
          color: '#e5e5f0',
          'font-size': 10,
          'text-wrap': 'ellipsis',
          'text-max-width': '110px',
          width: 26,
          height: 26,
          'border-width': 1,
          'border-color': '#3b3b52',
        },
      },
      {
        selector: 'node:selected',
        style: {
          'background-color': '#9ece6a',
          'border-color': '#9ece6a',
          'border-width': 2,
        },
      },
      {
        selector: 'edge',
        style: {
          width: 1.5,
          'line-color': '#4a4a68',
          'target-arrow-color': '#4a4a68',
          'target-arrow-shape': 'triangle',
          'curve-style': 'bezier',
          label: 'data(label)',
          color: '#9a9ab0',
          'font-size': 8,
          'text-rotation': 'autorotate',
        },
      },
    ],
    // Item 32: fit the graph to the (now full-size) container so the whole
    // render area is used.
    layout: { name: 'cose', animate: false, padding: 20, fit: true },
    wheelSensitivity: 0.2,
  });

  // Clicking a node opens the edit form; clicking the background closes it.
  memCy.on('tap', 'node', (evt) => {
    const node = evt.target;
    openMemoryEdit(node.data('id'), node.data('text'));
  });
  memCy.on('tap', (evt) => {
    if (evt.target === memCy) hideMemoryEdit();
  });

  // Keep the selection highlight in sync with the edit form.
  if (memSelectedId) {
    const sel = memCy.$id(memSelectedId);
    if (sel.length) sel.select();
  }
  requestAnimationFrame(fitMemoryGraph);
}

/** Open the edit form for a memory (id = entity name). */
function openMemoryEdit(id, text) {
  memSelectedId = id;
  if (memEditNameEl) memEditNameEl.textContent = id;
  if (memEditTextEl) memEditTextEl.value = text ?? '';
  if (memEditStatusEl) memEditStatusEl.textContent = '';
  if (memEditEl) memEditEl.classList.remove('hidden');
  if (memCy) {
    memCy.$('node').unselect();
    const sel = memCy.$id(id);
    if (sel.length) sel.select();
  }
}

/** Close the edit form (and clear the selection). */
function hideMemoryEdit() {
  memSelectedId = null;
  if (memEditEl) memEditEl.classList.add('hidden');
  if (memEditStatusEl) memEditStatusEl.textContent = '';
  if (memCy) memCy.$('node').unselect();
}

/** Save the edited memory text, then refresh the graph. */
async function saveMemoryEdit() {
  if (!memSelectedId || !memEditTextEl) return;
  const id = memSelectedId;
  const text = memEditTextEl.value;
  if (memEditSaveBtn) memEditSaveBtn.disabled = true;
  if (memEditStatusEl) memEditStatusEl.textContent = 'Saving…';
  let res;
  try {
    res = await window.assistant.memoryUpdate(id, text, memScope);
  } catch (e) {
    res = { ok: false, message: `Save failed: ${e?.message ?? e}` };
  }
  if (memEditSaveBtn) memEditSaveBtn.disabled = false;
  if (memEditStatusEl) {
    memEditStatusEl.textContent = res.ok ? 'Saved ✓' : res.message || 'Save failed.';
  }
  if (res.ok) {
    await refreshMemoryGraph();
    // Re-open the (possibly updated) edit form for the same memory.
    const node = memCy ? memCy.$id(id) : null;
    if (node && node.length) openMemoryEdit(id, node.data('text'));
    else hideMemoryEdit();
  }
}

/** Delete the selected memory, then refresh the graph. */
async function deleteMemoryEdit() {
  if (!memSelectedId) return;
  const id = memSelectedId;
  if (!confirm(`Delete memory "${id}" from the ${memScope} graph?`)) return;
  if (memEditDeleteBtn) memEditDeleteBtn.disabled = true;
  if (memEditStatusEl) memEditStatusEl.textContent = 'Deleting…';
  let res;
  try {
    res = await window.assistant.memoryDelete(id, memScope);
  } catch (e) {
    res = { ok: false, message: `Delete failed: ${e?.message ?? e}` };
  }
  if (memEditDeleteBtn) memEditDeleteBtn.disabled = false;
  if (res.ok) {
    hideMemoryEdit();
    await refreshMemoryGraph();
  } else if (memEditStatusEl) {
    memEditStatusEl.textContent = res.message || 'Delete failed.';
  }
}

// P1.5: the transient memory / context-notification / agent chips are PER-VIEW
// now — each ChatView flashes its own clone's status-bar chip
// (ChatView._showChip/_hideChip). The old global chip elements lived in the
// removed static chat pane.

// ---------- Multi-agent (agent pool): the Agents panel (builder + logic) ----------
// The Agents panel edits the agent pool (agents.json): a list of pool agents
// (name, model, spawnable, preset) with a per-agent editor form (persona,
// model, allowedTools, spawnable, samplingPreset, avatar) and a sampling-
// presets editor (list of SamplingPreset with temperature/top_p/etc.). It
// loads via agent:list / preset:list and re-renders after each save.

/** Build the Agents panel's DOM into `containerEl` (called once at init). */
function buildAgentsPanel(containerEl) {
  containerEl.classList.add('agents-panel');

  // ST rework (Fix 4): this panel now manages CHARACTERS from the unified
  // store — the old separate Character tab was merged in here. Create /
  // edit / delete / import / export, plus the sampling presets section.
  const header = document.createElement('div');
  header.className = 'agents-panel-header';
  const title = document.createElement('span');
  title.className = 'agents-panel-title';
  title.textContent = '🎭 Characters';
  header.appendChild(title);
  const newCharBtn = document.createElement('button');
  newCharBtn.className = 'agents-panel-new';
  newCharBtn.textContent = '+ New';
  newCharBtn.title = 'Create a new character';
  newCharBtn.addEventListener('click', () => openCharacterEditor(null));
  header.appendChild(newCharBtn);
  const importBtn = document.createElement('button');
  importBtn.className = 'agents-panel-new';
  importBtn.textContent = '📥 Import…';
  importBtn.title = 'Import a character card (chara_card_v2 JSON file)';
  importBtn.addEventListener('click', () => importCharacterFile());
  header.appendChild(importBtn);
  containerEl.appendChild(header);

  // Transient save-status line.
  agentsPanelStatusEl = document.createElement('div');
  agentsPanelStatusEl.className = 'agents-panel-status';
  agentsPanelStatusEl.textContent = '';
  containerEl.appendChild(agentsPanelStatusEl);

  // Client-side filter box (name / description).
  const searchWrap = document.createElement('div');
  searchWrap.className = 'agents-panel-search';
  const searchInput = document.createElement('input');
  searchInput.type = 'text';
  searchInput.className = 'agents-input agents-panel-search-input';
  searchInput.placeholder = 'Filter characters…';
  searchInput.addEventListener('input', () => {
    const q = searchInput.value.trim().toLowerCase();
    renderCharactersList(agentsPanelChars.filter((c) => !q || c.name.toLowerCase().includes(q) || (c.description || '').toLowerCase().includes(q)));
  });
  searchWrap.appendChild(searchInput);
  containerEl.appendChild(searchWrap);

  // The character list (scrollable).
  agentsPanelAgentsEl = document.createElement('div');
  agentsPanelAgentsEl.className = 'agents-panel-list';
  const loading = document.createElement('div');
  loading.className = 'agents-panel-empty';
  loading.textContent = 'Loading…';
  agentsPanelAgentsEl.appendChild(loading);
  containerEl.appendChild(agentsPanelAgentsEl);

  // Section: sampling presets.
  const presetHeader = document.createElement('div');
  presetHeader.className = 'agents-panel-section';
  const presetTitle = document.createElement('span');
  presetTitle.className = 'agents-panel-section-title';
  presetTitle.textContent = 'Sampling presets';
  presetHeader.appendChild(presetTitle);
  const newPresetBtn = document.createElement('button');
  newPresetBtn.className = 'agents-panel-new';
  newPresetBtn.textContent = '+ New preset';
  newPresetBtn.title = 'Add a new sampling preset';
  newPresetBtn.addEventListener('click', () => openPresetEditor(null));
  presetHeader.appendChild(newPresetBtn);
  containerEl.appendChild(presetHeader);

  // The presets list (scrollable).
  agentsPanelPresetsEl = document.createElement('div');
  agentsPanelPresetsEl.className = 'agents-panel-list';
  const presetLoading = document.createElement('div');
  presetLoading.className = 'agents-panel-empty';
  presetLoading.textContent = 'Loading…';
  agentsPanelPresetsEl.appendChild(presetLoading);
  containerEl.appendChild(agentsPanelPresetsEl);
}

/** Show a transient status line in the Agents panel (clears after 2.5s). */
function agentsPanelStatus(text) {
  if (!agentsPanelStatusEl) return;
  agentsPanelStatusEl.textContent = text;
  if (agentsPanelStatus._t) clearTimeout(agentsPanelStatus._t);
  agentsPanelStatus._t = setTimeout(() => {
    agentsPanelStatusEl.textContent = '';
  }, 2500);
}

/**
 * Fetch the character store + presets from the main process and render them.
 * Never throws: a failed fetch shows a friendly error line instead of
 * breaking the panel. Presets come from the unified preset store
 * (presets.json) via preset:list — agents.json is retired by the migration.
 */
async function refreshAgentsPanel() {
  let chars;
  try {
    chars = await window.assistant.charactersList();
  } catch (e) {
    if (agentsPanelAgentsEl) {
      agentsPanelAgentsEl.innerHTML = '';
      const err = document.createElement('div');
      err.className = 'agents-panel-empty';
      err.textContent = `Failed to load characters: ${e?.message ?? e}`;
      agentsPanelAgentsEl.appendChild(err);
    }
    return;
  }
  agentsPanelLoaded = true;
  agentsPanelChars = chars || [];
  renderCharactersList(agentsPanelChars);
  try {
    const presets = (await window.assistant.presetList()) || [];
    agentsPanelPresetNames = presets.map((p) => p.name);
    renderPresetsList(presets);
  } catch {
    agentsPanelPresetNames = [];
    renderPresetsList([]);
  }
}

/**
 * Render the character list (one row per stored character: avatar, name,
 * description, badges + explicit action buttons). Row click → editor.
 */
function renderCharactersList(chars) {
  if (!agentsPanelAgentsEl) return;
  agentsPanelAgentsEl.innerHTML = '';
  if (!chars.length) {
    const empty = document.createElement('div');
    empty.className = 'agents-panel-empty';
    empty.textContent = 'No characters yet. Click "+ New" or "Import…".';
    agentsPanelAgentsEl.appendChild(empty);
    return;
  }
  for (const c of chars) {
    const row = document.createElement('div');
    row.className = 'agents-row';

    // Header line: avatar + name + badges (click to edit).
    const head = document.createElement('div');
    head.className = 'agents-row-head';
    head.title = 'Click to edit';
    head.appendChild(characterAvatarEl(c));
    const name = document.createElement('span');
    name.className = 'agents-row-name';
    name.textContent = c.name;
    head.appendChild(name);
    if (c.spawnable) {
      const sb = document.createElement('span');
      sb.className = 'agents-badge agents-badge-spawnable';
      sb.textContent = 'spawnable';
      head.appendChild(sb);
    }
    head.addEventListener('click', () => openCharacterEditor(c.name));
    row.appendChild(head);

    // Description preview (truncated).
    const persona = document.createElement('div');
    persona.className = 'agents-row-persona';
    persona.textContent = c.description || '(no description)';
    row.appendChild(persona);

    // Action row: explicit group controls (Fix 2) + delete.
    const acts = document.createElement('div');
    acts.className = 'agents-row-actions';
    const addBtn = document.createElement('button');
    addBtn.className = 'agents-row-btn';
    addBtn.textContent = '＋ Chat';
    addBtn.title = 'Add to the active chat (as a group member)';
    addBtn.addEventListener('click', () => addCharToActiveChat(c.name));
    acts.appendChild(addBtn);
    const mainBtn = document.createElement('button');
    mainBtn.className = 'agents-row-btn';
    mainBtn.textContent = '⭐ Main';
    mainBtn.title = "Set as the active chat's main character";
    mainBtn.addEventListener('click', () => setCharAsMain(c.name));
    acts.appendChild(mainBtn);
    const delBtn = document.createElement('button');
    delBtn.className = 'agents-row-btn agents-row-btn-remove';
    delBtn.textContent = '🗑 Delete';
    delBtn.title = 'Delete this character';
    delBtn.addEventListener('click', () => deleteCharacterFromList(c.name));
    acts.appendChild(delBtn);
    row.appendChild(acts);

    agentsPanelAgentsEl.appendChild(row);
  }
}

/** Fix 2: add a character to the ACTIVE chat via the dedicated IPC. */
async function addCharToActiveChat(name) {
  const chatId = activeChatId();
  if (!chatId) { agentsPanelStatus('Open a chat first, then add members.'); return; }
  try {
    await window.assistant.chatAddMember(chatId, name);
    agentsPanelStatus(`Added ${name} to the active chat.`);
  } catch (e) {
    agentsPanelStatus(`Could not add ${name}: ${e?.message ?? e}`);
  }
}

/** Fix 1: set a character as the ACTIVE chat's main character. */
async function setCharAsMain(name) {
  const chatId = activeChatId();
  if (!chatId) { agentsPanelStatus("Open a chat first, then pick its main character."); return; }
  try {
    await window.assistant.chatSetCharacter(chatId, name);
    agentsPanelStatus(`${name} is now the active chat's main character.`);
  } catch (e) {
    agentsPanelStatus(`Could not set main: ${e?.message ?? e}`);
  }
}

/** Fix 4: delete a character from the grid (confirm first). */
async function deleteCharacterFromList(name) {
  if (!confirm(`Delete character "${name}"? Chats that reference it keep their history.`)) return;
  try {
    const res = await window.assistant.charactersRemove(name);
    agentsPanelStatus(res?.referencedBy?.length
      ? `Deleted "${name}" (still referenced by ${res.referencedBy.length} chat(s)).`
      : `Deleted "${name}".`);
    await refreshAgentsPanel();
  } catch (e) {
    agentsPanelStatus(`Delete failed: ${e?.message ?? e}`);
  }
}

/** Fix 4: import a character card from an external chara_card_v2 JSON file. */
async function importCharacterFile() {
  let res;
  try {
    res = await window.assistant.charactersImportFile();
  } catch (e) {
    agentsPanelStatus(`Import failed: ${e?.message ?? e}`);
    return;
  }
  if (!res || res.canceled) return;
  if (!res.ok || !res.card) { agentsPanelStatus(res?.message || 'Import failed.'); return; }
  const card = res.card;
  const baseName = (card.name || 'imported').trim() || 'imported';
  const existing = agentsPanelLoaded ? agentsPanelChars : await ensureCharacters();
  let name = baseName;
  let i = 2;
  while (existing.some((c) => c.name.toLowerCase() === name.toLowerCase())) name = `${baseName} ${i++}`;
  try {
    const up = await window.assistant.charactersUpsert({ name, card, assistant: { spawnable: true } });
    if (!up.ok) throw new Error(up.message || 'Save failed.');
    agentsPanelStatus(`Imported "${name}".`);
    await refreshAgentsPanel();
  } catch (e) {
    agentsPanelStatus(`Import failed: ${e?.message ?? e}`);
  }
}

/** Render the presets list (one row per preset: name + params). */
function renderPresetsList(presets) {
  if (!agentsPanelPresetsEl) return;
  agentsPanelPresetsEl.innerHTML = '';
  if (!presets.length) {
    const empty = document.createElement('div');
    empty.className = 'agents-panel-empty';
    empty.textContent = 'No sampling presets yet. Click "+ New preset".';
    agentsPanelPresetsEl.appendChild(empty);
    return;
  }
  for (const preset of presets) {
    const row = document.createElement('div');
    row.className = 'agents-row';
    const head = document.createElement('div');
    head.className = 'agents-row-head';
    head.title = 'Click to edit';

    const name = document.createElement('span');
    name.className = 'agents-row-name';
    name.textContent = preset.name;
    head.appendChild(name);

    const params = [];
    if (preset.temperature != null) params.push(`temp ${preset.temperature}`);
    if (preset.topP != null) params.push(`topP ${preset.topP}`);
    if (preset.presencePenalty != null) params.push(`pres ${preset.presencePenalty}`);
    if (preset.frequencyPenalty != null) params.push(`freq ${preset.frequencyPenalty}`);
    if (preset.maxTokens != null) params.push(`max ${preset.maxTokens}`);
    const paramsBadge = document.createElement('span');
    paramsBadge.className = 'agents-badge agents-badge-params';
    paramsBadge.textContent = params.length ? params.join(' · ') : 'defaults';
    head.appendChild(paramsBadge);

    head.addEventListener('click', () => openPresetEditor(preset));
    row.appendChild(head);
    agentsPanelPresetsEl.appendChild(row);
  }
}

/**
 * Item 11/19: group the flat tool list into categories (by name prefix) so the
 * per-agent allowed-tools checklist + auto-approved tree can be "sorted by type
 * of tool, so similar things are grouped together". Unknown tools fall to 'Other'.
 */
const TOOL_CATEGORIES = [
  { id: 'time', label: '⏰ Time & Timers', match: (n) => n === 'get_time' || n.startsWith('timer_') },
  { id: 'tasks', label: '✅ Tasks', match: (n) => n.startsWith('task_') },
  { id: 'agents', label: '🤖 Agents', match: (n) => n.startsWith('agent_') || n === 'subagent_permission_grant' || n === 'subagent_permission_deny' },
  { id: 'chats', label: '💬 Chats', match: (n) => n === 'list_chats' || n === 'read_chat' || n === 'start_new_chat' || n === 'summarize_chat' },
  { id: 'files', label: '📁 Files & Context', match: (n) => n === 'file_read' || n === 'list_context' || n === 'unload_attachment' || n === 'reload_attachment' },
  { id: 'screen', label: '🖥️ Screen & Input', match: (n) => n === 'screenshot' || n === 'screenshot_region' || n === 'mouse' },
  { id: 'terminal', label: '⌨ Terminal', match: (n) => n === 'terminal' },
  { id: 'skills', label: '📚 Skills', match: (n) => n.startsWith('skill') || n === 'list_skills' || n === 'load_skill' || n === 'create_skill' || n === 'modify_skill' || n === 'delete_skill' },
  { id: 'memory', label: '🧠 Memory', match: (n) => n.startsWith('memory') || n.includes('memory__') },
  { id: 'system', label: '⚙️ System', match: (n) => n === 'setup' || n === 'self_docs' },
];

/** Split a flat tool list into ordered [label, tools[]] category groups. */
function groupToolsByCategory(tools) {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const placed = new Set();
  const groups = [];
  for (const cat of TOOL_CATEGORIES) {
    const inCat = tools.filter((t) => cat.match(t.name));
    if (!inCat.length) continue;
    inCat.forEach((t) => placed.add(t.name));
    groups.push({ label: cat.label, tools: inCat });
  }
  const rest = tools.filter((t) => !placed.has(t.name));
  if (rest.length) groups.push({ label: '🔧 Other', tools: rest });
  return groups;
}

/**
 * Item 11/19: build a category tree of checkboxes bound to a Set of tool names.
 * Each group has a "select all" parent checkbox + one row per tool (name, gated
 * badge, description). Returns the container element + helpers. Used for BOTH
 * the allowed-tools checklist (item 11) and the auto-approved tools tree
 * (item 19) — the latter is filtered to the agent's allowed set.
 */
function buildToolTree(containerEl, { title, hint, tools, checked, onToggle }) {
  const root = document.createElement('div');
  root.className = 'agents-field agents-tool-tree';
  const label = document.createElement('label');
  label.className = 'agents-field-label';
  label.textContent = title;
  root.appendChild(label);
  if (hint) {
    const hintEl = document.createElement('div');
    hintEl.className = 'agents-tool-hint';
    hintEl.textContent = hint;
    root.appendChild(hintEl);
  }
  const tree = document.createElement('div');
  tree.className = 'agents-tree';
  root.appendChild(tree);

  const groups = groupToolsByCategory(tools);
  if (!groups.length) {
    const empty = document.createElement('div');
    empty.className = 'agents-tool-hint';
    empty.textContent = 'No tools available.';
    tree.appendChild(empty);
  }
  for (const group of groups) {
    const groupEl = document.createElement('details');
    groupEl.className = 'agents-tree-group';
    groupEl.open = true;
    const summary = document.createElement('summary');
    const gCheck = document.createElement('input');
    gCheck.type = 'checkbox';
    gCheck.title = 'Select all tools in this group';
    summary.appendChild(gCheck);
    const gLabel = document.createElement('span');
    gLabel.className = 'agents-tree-group-label';
    gLabel.textContent = `${group.label} (${group.tools.length})`;
    summary.appendChild(gLabel);
    groupEl.appendChild(summary);

    const rows = document.createElement('div');
    rows.className = 'agents-tree-rows';
    const rowChecks = [];
    for (const tool of group.tools) {
      const row = document.createElement('label');
      row.className = 'agents-tree-row' + (tool.gated ? ' gated' : '');
      const c = document.createElement('input');
      c.type = 'checkbox';
      c.value = tool.name;
      c.checked = checked.has(tool.name);
      c.addEventListener('change', () => {
        if (c.checked) checked.add(tool.name);
        else checked.delete(tool.name);
        syncGroupCheck();
        onToggle?.(tool.name, c.checked);
      });
      row.appendChild(c);
      const nm = document.createElement('span');
      nm.className = 'agents-tree-name';
      nm.textContent = tool.name;
      row.appendChild(nm);
      if (tool.gated) {
        const g = document.createElement('span');
        g.className = 'agents-tree-gated';
        g.title = 'This tool normally asks for approval before running.';
        g.textContent = '🔒 gated';
        row.appendChild(g);
      }
      if (tool.description) {
        const d = document.createElement('span');
        d.className = 'agents-tree-desc';
        d.textContent = tool.description;
        row.title = tool.description;
        row.appendChild(d);
      }
      rows.appendChild(row);
      rowChecks.push(c);
    }
    groupEl.appendChild(rows);
    tree.appendChild(groupEl);

    function syncGroupCheck() {
      const all = rowChecks.every((c) => c.checked);
      const some = rowChecks.some((c) => c.checked);
      gCheck.checked = all;
      gCheck.indeterminate = !all && some;
    }
    gCheck.addEventListener('change', () => {
      // Fix 2: capture the target state BEFORE toggling rows — each row's
      // dispatched 'change' re-runs syncGroupCheck(), which resets
      // gCheck.checked to the (not-yet-finished) all/indeterminate state, so
      // comparing against gCheck.checked mid-loop would only toggle the first
      // row per click.
      const target = gCheck.checked;
      for (const c of rowChecks) {
        if (c.checked !== target) {
          c.checked = target;
          c.dispatchEvent(new Event('change'));
        }
      }
    });
    syncGroupCheck();
  }
  containerEl.appendChild(root);
  return root;
}

/**
 * ST rework (Fix 4): open the CHARACTER editor form (a modal-like overlay
 * inside the Agents panel). `name` is null for a new character, otherwise the
 * stored character's name (the file stem — identity). The layout follows the
 * old agent-editor pattern: header (avatar + name + badges), an action row
 * (Save / Delete / Export / Cancel), then the card fields + assistant
 * settings (model, spawnable, talkativeness, sampling preset, allowed tools,
 * auto-approved tools, avatar). Saves go through characters:upsert (the
 * unified store); a name change on an existing character goes through
 * characters:rename first (moves file + assets and rewrites chat refs).
 */
// Fix 5: track the currently-open character editor overlay so re-opening it
// (e.g. clicking another group member's info button, or a different character
// row) REPLACES the old popup instead of stacking a second one on top.
let openCharacterEditorOverlay = null;
function closeOpenCharacterEditor() {
  if (openCharacterEditorOverlay) {
    openCharacterEditorOverlay.remove();
    openCharacterEditorOverlay = null;
  }
}

async function openCharacterEditor(name) {
  const isEdit = !!name;
  // The full tool list (name + description + gated flag) for the allowed-tools
  // checklist + auto-approved tree. Fetched once per editor open.
  let allTools = [];
  try {
    allTools = await window.assistant.toolsList();
  } catch {
    allTools = [];
  }
  if (!allTools.length) agentsPanelStatus('Could not load the tool list — the checklists will be empty.');
  // Item 19: the Settings>agent autonomous-mode list auto-approves its tools
  // for ALL agents (and is what NEW characters are seeded with). Read fresh.
  const defAutoApproved = new Set();
  try {
    const cfg = await window.assistant.configGet();
    const a = cfg?.agent ?? {};
    if (a.autonomousMode) for (const t of a.autonomousToolKinds ?? []) defAutoApproved.add(t);
  } catch {
    /* defaults stay empty */
  }

  // Load the existing record when editing.
  let rec = null;
  if (isEdit) {
    try {
      rec = await window.assistant.charactersGet(name);
    } catch {
      rec = null;
    }
    if (!rec) {
      agentsPanelStatus(`Could not load character "${name}".`);
      return;
    }
  }
  const card0 = rec?.card ?? {};
  const ext0 = rec?.assistant ?? { spawnable: true };

  // Fix 5: replace any editor that is still open (covers both entry points —
  // the group-chat member info button and the character list rows).
  closeOpenCharacterEditor();

  const overlay = document.createElement('div');
  overlay.className = 'agents-editor-overlay';

  const form = document.createElement('div');
  form.className = 'agents-editor';

  // --- Header: large avatar + name + info badges. ---
  const header = document.createElement('div');
  header.className = 'agents-editor-header';
  const avatarWrap = document.createElement('div');
  avatarWrap.className = 'agents-editor-avatar-wrap';
  const avatarPreview = document.createElement('div');
  avatarPreview.className = 'agents-editor-avatar';
  avatarWrap.appendChild(avatarPreview);
  // Small clear/reset badge at the picture's corner (shown only while an
  // avatar is set) — the ONLY avatar control besides clicking the picture.
  const clearAvBtn = document.createElement('button');
  clearAvBtn.className = 'agents-avatar-clear';
  clearAvBtn.textContent = '✕';
  clearAvBtn.title = 'Remove the avatar';
  avatarWrap.appendChild(clearAvBtn);
  header.appendChild(avatarWrap);
  const headerText = document.createElement('div');
  headerText.className = 'agents-editor-header-text';
  const heading = document.createElement('div');
  heading.className = 'agents-editor-title';
  heading.textContent = isEdit ? name : 'New character';
  headerText.appendChild(heading);
  const badges = document.createElement('div');
  badges.className = 'agents-editor-badges';
  if (ext0.model) {
    const mb = document.createElement('span');
    mb.className = 'agents-badge agents-badge-model';
    mb.textContent = ext0.model;
    badges.appendChild(mb);
  }
  const sb = document.createElement('span');
  sb.className = 'agents-badge ' + (ext0.spawnable ? 'agents-badge-spawnable' : 'agents-badge-main');
  sb.textContent = ext0.spawnable ? 'spawnable' : 'main';
  badges.appendChild(sb);
  if (ext0.samplingPreset) {
    const pb = document.createElement('span');
    pb.className = 'agents-badge agents-badge-preset';
    pb.textContent = `⚙ ${ext0.samplingPreset}`;
    badges.appendChild(pb);
  }
  headerText.appendChild(badges);
  header.appendChild(headerText);
  form.appendChild(header);

  // --- Action row (Save / Delete / Export / Cancel). ---
  const actions = document.createElement('div');
  actions.className = 'agents-editor-actions';
  const saveBtn = document.createElement('button');
  saveBtn.className = 'agents-editor-save';
  saveBtn.textContent = '💾 Save';
  saveBtn.title = 'Save character to the store (characters/<name>.json)';
  actions.appendChild(saveBtn);
  let deleteBtn = null;
  if (isEdit) {
    deleteBtn = document.createElement('button');
    deleteBtn.className = 'agents-editor-delete';
    deleteBtn.textContent = '🗑 Delete';
    deleteBtn.title = 'Delete this character';
    actions.appendChild(deleteBtn);
    const exportBtn = document.createElement('button');
    exportBtn.className = 'agents-editor-cancel';
    exportBtn.textContent = '📤 Export…';
    exportBtn.title = 'Export the card as a chara_card_v2 JSON file';
    exportBtn.addEventListener('click', async () => {
      try {
        const res = await window.assistant.charactersExportFile(name);
        if (res?.ok) agentsPanelStatus(`Exported to ${res.path}`);
        else if (!res?.canceled) agentsPanelStatus(res?.message || 'Export failed.');
      } catch (e) {
        agentsPanelStatus(`Export failed: ${e?.message ?? e}`);
      }
    });
    actions.appendChild(exportBtn);
  }
  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'agents-editor-cancel';
  cancelBtn.textContent = 'Cancel';
  actions.appendChild(cancelBtn);
  form.appendChild(actions);

  // --- Card fields. ---
  const nameInput = addAgentField(form, 'name', 'Name (identity)', card0.name ?? name ?? '', 'e.g. researcher — used as the participant key');
  const descInput = addAgentField(form, 'description', 'Description / Persona', card0.description ?? '', 'Main personality and behavior description…', true);
  const personalityInput = addAgentField(form, 'personality', 'Personality', card0.personality ?? '', 'Personality traits…', true);
  const scenarioInput = addAgentField(form, 'scenario', 'Scenario', card0.scenario ?? '', 'Scenario / setting…', true);
  const mesInput = addAgentField(form, 'mesExample', 'Example dialogue', card0.mesExample ?? '', '<<USER>> …\n<<CHAR>> …', true);
  const sysInput = addAgentField(form, 'systemPrompt', 'System prompt', card0.systemPrompt ?? '', 'Card-level system prompt (injected as additional instructions)…', true);
  const postHistInput = addAgentField(form, 'postHistoryInstructions', 'Post-history instructions', card0.postHistoryInstructions ?? '', 'Instructions to keep applying to the ongoing conversation…', true);
  const notesInput = addAgentField(form, 'creatorNotes', 'Creator notes', card0.creatorNotes ?? '', 'Creator notes (not injected into the prompt)…', true);
  const tagsInput = addAgentField(form, 'tags', 'Tags (comma-separated)', (card0.tags || []).join(', '), 'e.g. coder, helpful');

  // --- Assistant settings. ---
  const modelInput = addAgentField(form, 'model', 'Model (blank = main model)', ext0.model ?? '', 'Model name override for this character');
  // Fix 4: per-agent TTS voice (empty = the global default from Settings).
  const voiceField = document.createElement('div');
  voiceField.className = 'agents-field';
  const voiceLabel = document.createElement('label');
  voiceLabel.className = 'agents-field-label';
  voiceLabel.textContent = 'TTS voice (blank = global default)';
  voiceField.appendChild(voiceLabel);
  const voiceInput = document.createElement('input');
  voiceInput.type = 'text';
  voiceInput.className = 'agents-input';
  voiceInput.placeholder = 'e.g. en_US-lessac-medium or nova (empty = Settings default)';
  voiceInput.value = ext0.voice ?? '';
  voiceField.appendChild(voiceInput);
  form.appendChild(voiceField);
  // Offer the voices available for the configured TTS provider as suggestions.
  try {
    const voices = await window.assistant.speechVoices() ?? [];
    if (voices.length) {
      const dl = document.createElement('datalist');
      dl.id = 'char-voice-options';
      for (const v of voices) {
        const o = document.createElement('option');
        o.value = v;
        dl.appendChild(o);
      }
      form.appendChild(dl);
      voiceInput.setAttribute('list', 'char-voice-options');
    }
  } catch { /* no suggestions */ }
  // spawnable (checkbox)
  const spawnRow = document.createElement('label');
  spawnRow.className = 'agents-field agents-field-check';
  const spawnCheck = document.createElement('input');
  spawnCheck.type = 'checkbox';
  spawnCheck.checked = !!ext0.spawnable;
  spawnRow.appendChild(spawnCheck);
  const spawnLabel = document.createElement('span');
  spawnLabel.textContent = 'Spawnable (the main agent may pull this character into a chat)';
  spawnRow.appendChild(spawnLabel);
  form.appendChild(spawnRow);
  // talkativeness (0..1)
  const talkField = document.createElement('div');
  talkField.className = 'agents-field';
  const talkLabel = document.createElement('label');
  talkLabel.className = 'agents-field-label';
  talkLabel.textContent = 'Talkativeness (0–1, default 0.5)';
  talkField.appendChild(talkLabel);
  const talkInput = document.createElement('input');
  talkInput.type = 'number';
  talkInput.min = '0';
  talkInput.max = '1';
  talkInput.step = '0.05';
  talkInput.className = 'agents-input';
  talkInput.value = ext0.talkativeness ?? 0.5;
  talkField.appendChild(talkInput);
  form.appendChild(talkField);
  // samplingPreset (select)
  const presetSelect = document.createElement('select');
  presetSelect.className = 'agents-input';
  const noneOpt = document.createElement('option');
  noneOpt.value = '';
  noneOpt.textContent = '(none — use config defaults)';
  presetSelect.appendChild(noneOpt);
  for (const pn of agentsPanelPresetNames) {
    const opt = document.createElement('option');
    opt.value = pn;
    opt.textContent = pn;
    if (ext0.samplingPreset === pn) opt.selected = true;
    presetSelect.appendChild(opt);
  }
  const presetField = document.createElement('div');
  presetField.className = 'agents-field';
  const presetLabel = document.createElement('label');
  presetLabel.className = 'agents-field-label';
  presetLabel.textContent = 'Sampling preset';
  presetField.appendChild(presetLabel);
  presetField.appendChild(presetSelect);
  form.appendChild(presetField);
// --- Allowed tools (empty = FULL registry for user chats). ---
const hasExplicitAllowed = Array.isArray(ext0.allowedTools) && ext0.allowedTools.length > 0;
const allowedSet = new Set(hasExplicitAllowed ? ext0.allowedTools : []);
buildToolTree(form, {
  title: 'Allowed tools',
  hint: 'Which tools this character may call. An empty list means the FULL registry (characters in user chats are agents, not roleplay-only sprites).',
  tools: allTools,
  checked: allowedSet,
  // Fix 2: both trees derive from the same live state objects — when a tool
  // is toggled here, re-render the auto-approved tree so newly-allowed tools
  // appear there immediately (no save needed).
  onToggle: () => renderAutoApprovedTree(),
});
// --- Auto-approved tools (the per-character additions on top of the global
// Settings > Agent autonomous-mode list). Fix 2: rendered DYNAMICALLY from
// the live allowedSet/autoApprovedSet — checking a tool in "Allowed tools"
// makes it appear here at once; unchecking removes it. Persistence on Save
// is unchanged (the save handler still filters to the allowed set). ---
const autoApprovedSet = new Set([...defAutoApproved, ...(ext0.autoApprovedTools ?? [])]);
const autoApprovedContainer = document.createElement('div');
form.appendChild(autoApprovedContainer);
function renderAutoApprovedTree() {
  autoApprovedContainer.innerHTML = '';
  buildToolTree(autoApprovedContainer, {
    title: 'Auto-approved tools',
    hint: 'Allowed tools that run WITHOUT an approval prompt. The Settings > Agent autonomous-mode list applies to every character; this tree stores the per-character additions.',
    tools: allowedSet.size ? allTools.filter((t) => allowedSet.has(t.name)) : allTools,
    checked: autoApprovedSet,
  });
}
renderAutoApprovedTree();

  // --- Avatar (data URL). Clicking the profile picture in the header opens
  // the native file picker; the corner ✕ badge clears it. There is
  // deliberately NO pick/browse/path control anywhere else in the form. ---
  let avatarDataUrl = card0.avatar ?? '';
  const renderAvatarPreview = () => {
    avatarPreview.innerHTML = '';
    if (avatarDataUrl) {
      const img = document.createElement('img');
      img.src = avatarDataUrl;
      img.alt = nameInput.value || 'avatar';
      img.addEventListener('error', () => {
        avatarPreview.classList.add('fallback');
        avatarPreview.textContent = (nameInput.value || '?').trim()[0]?.toUpperCase() || '?';
      });
      avatarPreview.classList.remove('fallback');
      avatarPreview.appendChild(img);
    } else {
      avatarPreview.classList.add('fallback');
      avatarPreview.textContent = (nameInput.value || '?').trim()[0]?.toUpperCase() || '?';
    }
    clearAvBtn.classList.toggle('visible', !!avatarDataUrl);
  };
  // Fix 1: the profile picture in the header IS the pick button (shared with
  // nothing else now); a busy flag guards against double-opening the dialog.
  let avatarPicking = false;
  const pickAvatar = async () => {
    if (avatarPicking) return;
    avatarPicking = true;
    avatarPreview.classList.add('picking');
    try {
      let res;
      try {
        res = await window.assistant.agentAvatarPick();
      } catch (e) {
        res = { ok: false, message: `Failed: ${e?.message ?? e}` };
      }
      if (res.canceled) return;
      if (!res.ok) {
        agentsPanelStatus(res.message || 'Could not read the image.');
        return;
      }
      avatarDataUrl = res.dataUrl;
      renderAvatarPreview();
    } finally {
      avatarPicking = false;
      avatarPreview.classList.remove('picking');
    }
  };
  avatarPreview.addEventListener('click', pickAvatar);
  clearAvBtn.addEventListener('click', () => {
    avatarDataUrl = '';
    renderAvatarPreview();
  });
  nameInput.addEventListener('input', () => {
    if (!avatarDataUrl) renderAvatarPreview();
  });
  renderAvatarPreview();

  // The form sits inside a wrapper so the ✕ can anchor to the PANEL'S OWN
  // top-right corner (the wrapper is position:relative) instead of the app
  // window. The form itself stays the scroll container, so the ✕ remains
  // visible while the content scrolls and closes via the SAME path as Cancel
  // (closeThis clears the openCharacterEditorOverlay tracker).
  const wrap = document.createElement('div');
  wrap.className = 'agents-editor-wrap';
  wrap.appendChild(form);

  const floatClose = document.createElement('button');
  floatClose.className = 'agents-editor-float-close';
  floatClose.textContent = '✕';
  floatClose.title = 'Close character editor';
  wrap.appendChild(floatClose);

  overlay.appendChild(wrap);

  // Fix 5: closing this editor also clears the open-instance tracker.
  const closeThis = () => {
    if (openCharacterEditorOverlay === overlay) openCharacterEditorOverlay = null;
    overlay.remove();
  };

  cancelBtn.addEventListener('click', closeThis);
  floatClose.addEventListener('click', closeThis);
  saveBtn.addEventListener('click', async () => {
    const newName = nameInput.value.trim();
    if (!newName) {
      agentsPanelStatus('Name is required.');
      return;
    }
    if (newName === 'main' || newName === 'user') {
      agentsPanelStatus(`"${newName}" is a reserved name.`);
      return;
    }
    const allowedList = [...allowedSet].sort();
    const autoApprovedList = [...autoApprovedSet]
      .filter((t) => (!allowedSet.size || allowedSet.has(t)) && !defAutoApproved.has(t))
      .sort();
    // Build the normalized card (chara_card_v2 fields + extensions.assistant).
    const tags = tagsInput.value.split(',').map((s) => s.trim()).filter(Boolean);
    const card = {
      name: newName,
      description: descInput.value || undefined,
      personality: personalityInput.value || undefined,
      scenario: scenarioInput.value || undefined,
      mesExample: mesInput.value || undefined,
      systemPrompt: sysInput.value || undefined,
      postHistoryInstructions: postHistInput.value || undefined,
      creatorNotes: notesInput.value || undefined,
      tags: tags.length ? tags : undefined,
    };
    if (avatarDataUrl) card.avatar = avatarDataUrl;
    const ext = {
      spawnable: spawnCheck.checked,
      model: modelInput.value.trim() || undefined,
      samplingPreset: presetSelect.value || undefined,
      talkativeness: Number.isFinite(Number(talkInput.value)) ? Number(talkInput.value) : 0.5,
      // Fix 4: per-agent TTS voice (empty = the global Settings default).
      voice: voiceInput.value.trim() || undefined,
    };
    if (allowedList.length) ext.allowedTools = allowedList;
    if (autoApprovedList.length) ext.autoApprovedTools = autoApprovedList;
    // Preserve any foreign extension keys already on the card.
    const extensions = { ...(card0.extensions ?? {}), assistant: ext };
    saveBtn.disabled = true;
    try {
      let finalName = newName;
      if (isEdit && newName !== name) {
        // Identity change → rename first (moves file + assets, rewrites the
        // chat references), then update the content under the new name.
        const ok = await window.assistant.charactersRename(name, newName);
        if (!ok) throw new Error(`Could not rename "${name}" to "${newName}".`);
        finalName = newName;
      }
      const res = await window.assistant.charactersUpsert({ name: finalName, card: { ...card, extensions }, assistant: ext });
      if (!res.ok) throw new Error(res.message || 'Save failed.');
      agentsPanelStatus(`Saved character "${finalName}".`);
      closeThis();
      await refreshAgentsPanel();
    } catch (e) {
      agentsPanelStatus(`Save failed: ${e?.message ?? e}`);
      saveBtn.disabled = false;
    }
  });
  if (deleteBtn) {
    deleteBtn.addEventListener('click', async () => {
      if (!confirm(`Delete character "${name}"? Chats that reference it keep their history.`)) return;
      deleteBtn.disabled = true;
      try {
        const res = await window.assistant.charactersRemove(name);
        agentsPanelStatus(res?.referencedBy?.length
          ? `Deleted "${name}" (still referenced by ${res.referencedBy.length} chat(s)).`
          : `Deleted "${name}".`);
        closeThis();
        await refreshAgentsPanel();
      } catch (e) {
        agentsPanelStatus(`Delete failed: ${e?.message ?? e}`);
        deleteBtn.disabled = false;
      }
    });
  }

  // Append to the panel container (the overlay is positioned within it).
  const panelEl = agentsPanelAgentsEl?.closest('.agents-panel');
  (panelEl ?? document.body).appendChild(overlay);
  openCharacterEditorOverlay = overlay; // Fix 5
  // Initial sizing pass: the form is now in the DOM with saved values
  // populated, so grow every long-text field to show ALL of its content
  // without scrolling inside the box (per-field re-sizing happens on input).
  form.querySelectorAll('textarea.agents-textarea').forEach(autoGrowTextarea);
  nameInput.focus();
}


/** Grow a textarea so ALL of its content is visible (no inner scroll). */
function autoGrowTextarea(el) {
  el.style.height = 'auto';
  // +1px guards against sub-pixel rounding clipping the last line.
  el.style.height = `${el.scrollHeight + 1}px`;
}

/** Add a labeled text/textarea field to the agent editor form. */
function addAgentField(form, key, label, value, placeholder, isTextarea) {
  const field = document.createElement('div');
  field.className = 'agents-field';
  const labelEl = document.createElement('label');
  labelEl.className = 'agents-field-label';
  labelEl.textContent = label;
  field.appendChild(labelEl);
  let input;
  if (isTextarea) {
    input = document.createElement('textarea');
    input.className = 'agents-input agents-textarea';
    input.rows = 3;
    // Auto-expand on every edit so the whole content stays visible. The
    // initial sizing pass runs once the editor is appended to the DOM
    // (openCharacterEditor), when scrollHeight is measurable.
    input.addEventListener('input', () => autoGrowTextarea(input));
  } else {
    input = document.createElement('input');
    input.type = 'text';
    input.className = 'agents-input';
  }
  input.value = value ?? '';
  if (placeholder) input.placeholder = placeholder;
  field.appendChild(input);
  form.appendChild(field);
  return input;
}

/**
 * Open the preset editor form. `preset` is null for a new preset. The form
 * has: name + the optional numeric sampling params (temperature, topP,
 * presencePenalty, frequencyPenalty, maxTokens).
 */
function openPresetEditor(preset) {
  const isEdit = !!preset;
  const overlay = document.createElement('div');
  overlay.className = 'agents-editor-overlay';

  const form = document.createElement('div');
  form.className = 'agents-editor';

  const heading = document.createElement('div');
  heading.className = 'agents-editor-title';
  heading.textContent = isEdit ? `Edit preset: ${preset.name}` : 'New sampling preset';
  form.appendChild(heading);

  const nameInput = addAgentField(form, 'name', 'Name', preset?.name ?? '', 'e.g. default');
  const numFields = [
    ['temperature', 'Temperature', preset?.temperature],
    ['topP', 'Top P', preset?.topP],
    ['presencePenalty', 'Presence penalty', preset?.presencePenalty],
    ['frequencyPenalty', 'Frequency penalty', preset?.frequencyPenalty],
    ['maxTokens', 'Max tokens', preset?.maxTokens],
  ];
  const inputs = {};
  for (const [key, label, val] of numFields) {
    const field = document.createElement('div');
    field.className = 'agents-field';
    const labelEl = document.createElement('label');
    labelEl.className = 'agents-field-label';
    labelEl.textContent = label;
    field.appendChild(labelEl);
    const input = document.createElement('input');
    input.type = 'number';
    input.step = 'any';
    input.className = 'agents-input';
    input.value = val ?? '';
    input.placeholder = 'default';
    field.appendChild(input);
    form.appendChild(field);
    inputs[key] = input;
  }

  const buttons = document.createElement('div');
  buttons.className = 'agents-editor-buttons';
  const saveBtn = document.createElement('button');
  saveBtn.className = 'agents-editor-save';
  saveBtn.textContent = 'Save';
  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'agents-editor-cancel';
  cancelBtn.textContent = 'Cancel';
  buttons.appendChild(saveBtn);
  buttons.appendChild(cancelBtn);
  form.appendChild(buttons);

  overlay.appendChild(form);

  cancelBtn.addEventListener('click', () => overlay.remove());
  saveBtn.addEventListener('click', async () => {
    const name = nameInput.value.trim();
    if (!name) {
      agentsPanelStatus('Name is required.');
      return;
    }
    const def = { name };
    for (const [key] of numFields) {
      const raw = inputs[key].value.trim();
      if (raw !== '') {
        const n = Number(raw);
        if (!Number.isNaN(n)) def[key] = n;
      }
    }
    saveBtn.disabled = true;
    try {
      await window.assistant.presetSave(def);
      agentsPanelStatus(`Saved preset "${name}".`);
      overlay.remove();
      await refreshAgentsPanel();
    } catch (e) {
      agentsPanelStatus(`Save failed: ${e?.message ?? e}`);
      saveBtn.disabled = false;
    }
  });

  const panelEl = agentsPanelAgentsEl?.closest('.agents-panel');
  (panelEl ?? document.body).appendChild(overlay);
  nameInput.focus();
}

// ---------- MCP servers panel: build + refresh ----------

/** Build the MCP panel's DOM into `containerEl` (called once at init). */
function buildMcpPanel(containerEl) {
  containerEl.classList.add('mcp-panel');

  // Header: title + Refresh button.
  const header = document.createElement('div');
  header.className = 'mcp-panel-header';
  const title = document.createElement('span');
  title.className = 'mcp-panel-title';
  title.textContent = '🔌 MCP Servers';
  header.appendChild(title);
  mcpPanelRefreshBtn = document.createElement('button');
  mcpPanelRefreshBtn.className = 'mcp-panel-refresh';
  mcpPanelRefreshBtn.textContent = '↻ Refresh';
  mcpPanelRefreshBtn.title = 'Re-query the MCP server status';
  mcpPanelRefreshBtn.addEventListener('click', () => refreshMcpPanel());
  header.appendChild(mcpPanelRefreshBtn);
  containerEl.appendChild(header);

  // Server list (scrollable).
  mcpPanelListEl = document.createElement('div');
  mcpPanelListEl.className = 'mcp-panel-list';
  const loading = document.createElement('div');
  loading.className = 'mcp-panel-empty';
  loading.textContent = 'Loading…';
  mcpPanelListEl.appendChild(loading);
  containerEl.appendChild(mcpPanelListEl);

  // Hint line: internal server URL + masked bearer token.
  mcpPanelHintEl = document.createElement('div');
  mcpPanelHintEl.className = 'mcp-panel-hint';
  mcpPanelHintEl.textContent = 'Loading…';
  containerEl.appendChild(mcpPanelHintEl);
}

/**
 * Fetch the MCP status from the main process and render it. Never throws:
 * a failed fetch shows a friendly error line instead of breaking the panel.
 */
async function refreshMcpPanel() {
  if (mcpPanelRefreshing) return; // don't stack concurrent fetches
  mcpPanelRefreshing = true;
  if (mcpPanelRefreshBtn) mcpPanelRefreshBtn.disabled = true;
  let status;
  try {
    status = await window.assistant.mcpStatus();
  } catch (e) {
    status = {
      servers: [],
      internalUrl: '',
      internalTokenMasked: '',
      internalEnabled: false,
      _error: `Failed to query MCP status: ${e?.message ?? e}`,
    };
  }
  mcpPanelRefreshing = false;
  if (mcpPanelRefreshBtn) mcpPanelRefreshBtn.disabled = false;
  renderMcpPanel(status);
}

/** Render an McpStatus snapshot into the panel (server rows + hint line). */
function renderMcpPanel(status) {
  if (!mcpPanelListEl) return;

  // Hint line: internal server URL + masked token (never the full token).
  if (mcpPanelHintEl) {
    if (status._error) {
      mcpPanelHintEl.textContent = status._error;
      mcpPanelHintEl.classList.add('error');
    } else {
      mcpPanelHintEl.classList.remove('error');
      mcpPanelHintEl.textContent =
        `Internal server: ${status.internalUrl} — bearer token ` +
        `${status.internalTokenMasked} (full token in the startup console / config).`;
    }
  }

  // Rebuild the server list (cheap: a handful of rows). Item 1: capture the
  // user's expanded rows first and re-apply them after the rebuild.
  captureMcpExpanded();
  mcpPanelListEl.innerHTML = '';
  if (status._error || !status.servers || status.servers.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'mcp-panel-empty';
    empty.textContent = status._error || 'No MCP servers configured.';
    mcpPanelListEl.appendChild(empty);
    return;
  }

  for (const server of status.servers) {
    mcpPanelListEl.appendChild(buildMcpServerRow(server));
  }
  restoreMcpExpanded();
}

// ---------- Multi-agent (task system): Tasks panel -------------------------
// The shared checklist for the current chat's project. The data comes from
// the task:list / task:summary IPC (initial load + Refresh) and updates LIVE
// on the `task-updated` UIEvent (handled in the main onUIEvent switch).

/** Build the Tasks panel's DOM into `containerEl` (called once at init). */
function buildTaskPanel(containerEl) {
  containerEl.classList.add('task-panel');

  // Header: title + Refresh button.
  const header = document.createElement('div');
  header.className = 'task-panel-header';
  const title = document.createElement('span');
  title.className = 'task-panel-title';
  title.textContent = '✅ Tasks';
  header.appendChild(title);
  taskPanelRefreshBtn = document.createElement('button');
  taskPanelRefreshBtn.className = 'task-panel-refresh';
  taskPanelRefreshBtn.textContent = '↻ Refresh';
  taskPanelRefreshBtn.title = 'Re-fetch the shared checklist';
  taskPanelRefreshBtn.addEventListener('click', () => refreshTaskPanel());
  header.appendChild(taskPanelRefreshBtn);
  containerEl.appendChild(header);

  // One-line progress summary (e.g. "5/9 done, 1 in progress, 1 blocked").
  taskPanelSummaryEl = document.createElement('div');
  taskPanelSummaryEl.className = 'task-panel-summary';
  taskPanelSummaryEl.textContent = 'Loading…';
  containerEl.appendChild(taskPanelSummaryEl);

  // The checklist (monospace, scrollable).
  taskPanelListEl = document.createElement('div');
  taskPanelListEl.className = 'task-panel-list';
  const loading = document.createElement('div');
  loading.className = 'task-panel-empty';
  loading.textContent = 'Loading…';
  taskPanelListEl.appendChild(loading);
  containerEl.appendChild(taskPanelListEl);
}

/** The chatId for the active chat tab (null when none) — item 22/D2. */
function activeTaskChatId() {
  if (!activeChatPanelId) return null;
  for (const [chatId, entry] of chatViews) {
    if (entry.panelId === activeChatPanelId) return chatId;
  }
  return null;
}

/**
 * Fetch the shared checklist + summary from the main process and render them.
 * Never throws: a failed fetch shows a friendly error line instead of
 * breaking the panel.
 */
async function refreshTaskPanel() {
  let listText;
  let summary;
  try {
    // Item 22 (D2): pass the ACTIVE tab's chatId — per-chat task lists. Tab
    // activation is renderer-local (main's currentChat only changes on
    // open/new/rotate), so the panel must tell main which chat it shows.
    const activeChatId = activeTaskChatId();
    [listText, summary] = await Promise.all([
      window.assistant.taskList(undefined, activeChatId),
      window.assistant.taskSummary(activeChatId),
    ]);
  } catch (e) {
    listText = `Failed to load the task list: ${e?.message ?? e}`;
    summary = '';
  }
  taskPanelLoaded = true;
  if (taskPanelSummaryEl) taskPanelSummaryEl.textContent = summary || 'No tasks yet.';
  if (!taskPanelListEl) return;
  taskPanelListEl.innerHTML = '';
  if (listText) {
    const pre = document.createElement('pre');
    pre.className = 'task-checklist';
    pre.textContent = listText;
    taskPanelListEl.appendChild(pre);
  } else {
    const empty = document.createElement('div');
    empty.className = 'task-panel-empty';
    empty.textContent = 'No tasks yet.';
    taskPanelListEl.appendChild(empty);
  }
}

// ---------- Item 16 (D3): Timers panel -----------------------------------
// The pending named countdowns/reminders (same data the timer_* tools use).
// Data comes from the timers:list IPC (initial load + Refresh + onActivate);
// a fired timer's `timer-fired` UIEvent triggers a re-fetch while visible.

/** Build the Timers panel's DOM into `containerEl` (called once at init). */
function buildTimersPanel(containerEl) {
  containerEl.classList.add('timers-panel');

  const header = document.createElement('div');
  header.className = 'task-panel-header';
  const title = document.createElement('span');
  title.className = 'task-panel-title';
  title.textContent = '⏰ Timers';
  header.appendChild(title);
  timersPanelRefreshBtn = document.createElement('button');
  timersPanelRefreshBtn.className = 'task-panel-refresh';
  timersPanelRefreshBtn.textContent = '↻ Refresh';
  timersPanelRefreshBtn.title = 'Re-fetch the pending timers';
  timersPanelRefreshBtn.addEventListener('click', () => refreshTimersPanel());
  header.appendChild(timersPanelRefreshBtn);
  containerEl.appendChild(header);

  timersPanelListEl = document.createElement('div');
  timersPanelListEl.className = 'task-panel-list';
  const loading = document.createElement('div');
  loading.className = 'task-panel-empty';
  loading.textContent = 'Loading…';
  timersPanelListEl.appendChild(loading);
  containerEl.appendChild(timersPanelListEl);
}

/** Fetch the pending timers from main and render them. Never throws. */
async function refreshTimersPanel() {
  if (!timersPanelListEl) return;
  let text = '';
  try {
    const timers = await window.assistant.timerList();
    if (!Array.isArray(timers) || !timers.length) {
      text = 'No pending timers.';
    } else {
      // Item 13: local time display + linked-task title (main resolves it).
      // Item 25-timer (D13): no timer ids here — they are agent-facing only.
      const now = Date.now();
      text = `Pending timers (${timers.length}), soonest first:\n` + timers.map((t) => {
        const ms = t.firesAt - now;
        const when = new Date(t.firesAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
        const recurring = t.recurringMs ? `, every ${Math.round(t.recurringMs / 1000)}s` : '';
        const task = t.taskTitle ? `, task: ${t.taskTitle}${t.markDoneOnFire ? ' (auto-done on fire)' : ''}` : '';
        return `- ${t.name}: fires at ${when} (${formatTimerRemaining(ms)})${recurring}${task}`;
      }).join('\n');
    }
  } catch (e) {
    text = `Failed to load the timers: ${e?.message ?? e}`;
  }
  timersPanelListEl.innerHTML = '';
  const pre = document.createElement('pre');
  pre.className = 'task-checklist';
  pre.textContent = text;
  timersPanelListEl.appendChild(pre);
}

/** Human-readable remaining time (e.g. "2m 05s", "1h 03m", "45s"). */
function formatTimerRemaining(ms) {
  if (ms <= 0) return 'now';
  const totalSec = Math.ceil(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

/** Build one expandable server row (status dot, name, badge, tools, error). */
function buildMcpServerRow(server) {
  const row = document.createElement('div');
  row.className = 'mcp-server-row';

  // Header line: dot + name + kind badge + tool count (click to expand).
  const head = document.createElement('div');
  head.className = 'mcp-server-head';
  head.title = 'Click to expand/collapse';

  const dot = document.createElement('span');
  dot.className = 'mcp-dot mcp-dot-' + server.state;
  dot.title = server.state === 'connected' ? 'Connected' : server.state === 'error' ? 'Error' : 'Not started';
  head.appendChild(dot);

  const name = document.createElement('span');
  name.className = 'mcp-server-name';
  name.textContent = server.name;
  head.appendChild(name);

  const badge = document.createElement('span');
  badge.className = 'mcp-badge mcp-badge-' + server.kind;
  badge.textContent = server.kind === 'internal' ? 'internal' : 'external';
  head.appendChild(badge);

  const count = document.createElement('span');
  count.className = 'mcp-server-count';
  count.textContent = `${server.toolCount} tool${server.toolCount === 1 ? '' : 's'}`;
  head.appendChild(count);

  const caret = document.createElement('span');
  caret.className = 'mcp-caret';
  caret.textContent = '▸';
  head.appendChild(caret);

  head.addEventListener('click', () => {
    const open = row.classList.toggle('open');
    caret.textContent = open ? '▾' : '▸';
  });
  row.appendChild(head);

  // Detail (hidden until expanded): transport, tool list, error message.
  const detail = document.createElement('div');
  detail.className = 'mcp-server-detail';

  const transport = document.createElement('div');
  transport.className = 'mcp-server-transport';
  transport.textContent = server.transport;
  transport.title = server.transport;
  detail.appendChild(transport);

  if (server.error) {
    const err = document.createElement('div');
    err.className = 'mcp-server-error';
    err.textContent = server.error;
    detail.appendChild(err);
  }

  if (server.tools.length > 0) {
    const toolsLabel = document.createElement('div');
    toolsLabel.className = 'mcp-tools-label';
    toolsLabel.textContent = `Tools (${server.tools.length})`;
    detail.appendChild(toolsLabel);

    const tools = document.createElement('div');
    tools.className = 'mcp-tools';
    for (const t of server.tools) {
      const item = document.createElement('div');
      item.className = 'mcp-tool';
      const tName = document.createElement('span');
      tName.className = 'mcp-tool-name';
      tName.textContent = t.name;
      item.appendChild(tName);
      if (t.description) {
        const tDesc = document.createElement('span');
        tDesc.className = 'mcp-tool-desc';
        tDesc.textContent = t.description;
        tDesc.title = t.description;
        item.appendChild(tDesc);
      }
      tools.appendChild(item);
    }
    detail.appendChild(tools);
  } else if (!server.error) {
    const none = document.createElement('div');
    none.className = 'mcp-tools-none';
    none.textContent = server.state === 'connected' ? 'No tools exposed.' : 'Not connected — no tools listed.';
    detail.appendChild(none);
  }

  row.appendChild(detail);
  return row;
}

// ---------- Load avatars from config at startup ----------
// (The Character panel no longer edits these — item 30 moved avatar editing
// to the Agents panel. The values still feed the user/assistant bubble
// fallbacks via makeAvatarEl.)
window.assistant
  .configGet()
  .then((cfg) => {
    avatarUser = cfg?.ui?.avatarUser || '';
    avatarAssistant = cfg?.ui?.avatarAssistant || '';
    refreshChatAvatars();
  })
  .catch(() => {});

// ---------- Speech: STT (mic) + TTS (speaker) ----------
// Local-first: STT = whisper.cpp, TTS = piper (main process runs the
// binaries); OpenAI is a secondary option. The renderer only records audio
// (MediaRecorder), plays audio (HTMLAudioElement), and persists settings.

// P1.5: the mic/tts buttons live in each chat view's clone (chat-pane-template)
// — ChatView._wire() calls window.__speechMicClick / __speechTtsClick with the
// per-view button. Recording is global, so we track WHICH view's mic started it
// (recordingMicBtn) and which input to insert into (set at start).

let recordingMicBtn = null; // the mic button that started the current recording
let recordingInputEl = null; // the chat input the transcription inserts into

// --- STT: mic recording + transcription -------------------------------------

let mediaRecorder = null;
let mediaStream = null;
let recordedChunks = [];
let recording = false;
let transcribing = false;
let recordTimer = null;
const MAX_RECORD_MS = 60_000; // auto-stop after ~60s

/** Pick a supported audio MIME type for MediaRecorder. */
function pickAudioMime() {
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  for (const c of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(c)) return c;
  }
  return '';
}

function setMicState(state) {
  // state: 'idle' | 'recording' | 'transcribing' — applied to the view's mic
  // button that started the recording (null once idle).
  const btn = recordingMicBtn;
  if (!btn) return;
  btn.classList.toggle('recording', state === 'recording');
  btn.classList.toggle('transcribing', state === 'transcribing');
  btn.textContent = state === 'transcribing' ? '⏳' : '🎤';
  btn.title =
    state === 'recording'
      ? 'Stop recording'
      : state === 'transcribing'
        ? 'Transcribing…'
        : 'Dictate (speech-to-text)';
  btn.disabled = state === 'transcribing';
  if (state === 'idle') recordingMicBtn = null;
}

function stopRecording() {
  recording = false;
  if (recordTimer) {
    clearTimeout(recordTimer);
    recordTimer = null;
  }
  if (mediaStream) {
    for (const t of mediaStream.getTracks()) t.stop();
    mediaStream = null;
  }
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    try {
      mediaRecorder.stop();
    } catch {
      /* ignore */
    }
  }
  setMicState('idle');
}

async function startRecording() {
  if (transcribing) return;
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    mediaStream = null;
    showSpeechNotice(`Microphone unavailable: ${e?.message ?? e}`);
    return;
  }
  const mime = pickAudioMime();
  try {
    mediaRecorder = new MediaRecorder(mediaStream, mime ? { mimeType: mime } : undefined);
  } catch (e) {
    stopRecording();
    showSpeechNotice(`Could not start recording: ${e?.message ?? e}`);
    return;
  }
  recordedChunks = [];
  mediaRecorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) recordedChunks.push(ev.data);
  };
  mediaRecorder.onstop = () => {
    const blob = new Blob(recordedChunks, { type: mediaRecorder.mimeType || 'audio/webm' });
    recordedChunks = [];
    if (blob.size > 0) void transcribeRecording(blob);
    else showSpeechNotice('Recording was empty.');
  };
  mediaRecorder.start(250); // gather data in 250ms chunks
  recording = true;
  setMicState('recording');
  // Auto-stop after ~60s.
  recordTimer = setTimeout(() => {
    if (recording) stopRecording();
  }, MAX_RECORD_MS);
}

/** Convert a Blob to a base64 string (no data-URL prefix). */
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(',')[1] || '');
    fr.onerror = () => reject(fr.error);
    fr.readAsDataURL(blob);
  });
}

/** Send the recording to main for transcription; insert the text on success. */
async function transcribeRecording(blob) {
  setMicState('transcribing');
  transcribing = true;
  try {
    const base64 = await blobToBase64(blob);
    const res = await window.assistant.speechTranscribe(base64, blob.type);
    if (res?.ok && res.text) {
      // Append to the chat input that started the recording (cursor at end) —
      // do NOT auto-send.
      const el = recordingInputEl;
      if (el) {
        const existing = el.value;
        el.value = existing ? existing.replace(/\s*$/, ' ') + res.text : res.text;
        el.focus();
        const len = el.value.length;
        el.setSelectionRange(len, len);
      }
    } else {
      showSpeechNotice(res?.error || 'Transcription failed.');
    }
  } catch (e) {
    showSpeechNotice(`Transcription failed: ${e?.message ?? e}`);
  } finally {
    transcribing = false;
    setMicState('idle');
  }
}

// P1.5: wired PER VIEW by ChatView._wire() — the click toggles recording for
// THIS view's mic button + input.
window.__speechMicClick = (inputEl, micBtn) => {
  if (recording) {
    stopRecording();
  } else {
    recordingInputEl = inputEl;
    recordingMicBtn = micBtn;
    void startRecording();
  }
};

// --- TTS: playback + per-bubble speaker --------------------------------------

let ttsEnabled = false;
let ttsAutoRead = false;
/** The one audio element used for all TTS playback (stop = pause + reset). */
const ttsAudio = new Audio();
let speakingBtn = null; // the .msg-speak button currently playing (or null)
/** In-memory cache of synthesized audio: (voice + text) → data URL (last ~10).
 *  Fix 4: the key includes the resolved voice so the same text in two different
 *  voices does not collide. */
const ttsCache = new Map();
const TTS_CACHE_MAX = 10;

function cacheTts(key, dataUrl) {
  ttsCache.delete(key); // refresh recency
  ttsCache.set(key, dataUrl);
  while (ttsCache.size > TTS_CACHE_MAX) {
    const oldest = ttsCache.keys().next().value;
    ttsCache.delete(oldest);
  }
}

/** Strip Markdown so only plain prose is spoken (fenced code is skipped). */
function stripMarkdownForSpeech(md) {
  if (!md) return '';
  let t = String(md);
  // Remove fenced code blocks entirely (``` ... ``` and ~~~ ... ~~~).
  t = t.replace(/```[\s\S]*?```/g, ' ');
  t = t.replace(/~~~[\s\S]*?~~~/g, ' ');
  // Remove inline code spans (keep nothing — code is not speakable).
  t = t.replace(/`[^`\n]*`/g, ' ');
  // Remove images, then links (keep the link text).
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
  t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  // Remove HTML tags.
  t = t.replace(/<[^>\n]+>/g, ' ');
  // Headings / blockquote markers / list bullets / table pipes.
  t = t.replace(/^\s{0,3}#{1,6}\s+/gm, '');
  t = t.replace(/^\s{0,3}>\s?/gm, '');
  t = t.replace(/^\s*[-*+]\s+/gm, '');
  t = t.replace(/^\s*\d+\.\s+/gm, '');
  t = t.replace(/\|/g, ' ');
  // Horizontal rules.
  t = t.replace(/^\s{0,3}([-*_])\s*(\1\s*){2,}$/gm, ' ');
  // Bold/italic/strikethrough markers.
  t = t.replace(/(\*\*|__)(.*?)\1/g, '$2');
  t = t.replace(/(\*|_)(.*?)\1/g, '$2');
  t = t.replace(/~~(.*?)~~/g, '$1');
  // Collapse whitespace.
  t = t.replace(/[ \t]+/g, ' ');
  t = t.replace(/\s*\n\s*/g, '. ');
  return t.replace(/\s*([.!?])\s*/g, '$1 ').replace(/\.{2,}/g, '.').trim();
}

// --- TTS: per-chat queue + streaming auto-read --------------------------------
// Playback is queued PER CHAT so several messages (group replies, multi-part
// answers) play start-to-finish in order instead of each new one cutting the
// previous off. A single shared <audio> element serializes playback; pumpTts()
// always prefers the ACTIVE chat's queue so switching chats doesn't interleave
// unrelated speech.
//
// Auto-read starts DURING streaming: ChatView feeds raw deltas in via
// window.__ttsOnDelta, which buffers them and hands complete sentences to the
// queue as they arrive (fenced code is skipped). When a bubble finalizes,
// window.__ttsOnStreamEnd flushes the remainder. A [PASS] turn is never spoken
// (see isPassText) and is not rendered as a bubble (ChatView removes it).

/** Per-chat FIFO of {text, btn} items awaiting playback. */
const ttsQueues = new Map(); // chatId -> item[]
/** Streaming sessions: raw text buffered + how far we've fed to the queue. */
const ttsStreamSessions = new Map(); // chatId -> {chatId, buf, pos, inFence, fence}
let ttsBusy = false; // an item is being synthesized or playing
let ttsPlayingChat = null; // chatId of the in-flight item (null when idle)
let ttsCurrentItem = null; // the exact queued item currently in flight

/** The group-chat pass marker — never spoken, never a bubble. */
function isPassText(t) {
  return String(t ?? '').trim().toLowerCase() === '[pass]';
}

/** Silent per-turn tool-use notes (group chat): LLM-context only — never a
 *  bubble (chat-view.js filters the hiddenFromUI marker) and never spoken.
 *  Text-based fallback in case any speech path receives the note's text
 *  without its message object. */
function isToolUseNoteText(t) {
  return String(t ?? '').trim().startsWith('[tool-use note]');
}

/** A sentence boundary: terminal punctuation (+ closing quotes) followed by a
 *  space+capital/digit/quote/open-paren or a newline. Never matches at the very
 *  end of the buffer, so an in-progress last sentence stays buffered. */
const SENTENCE_RE = /[.!?]+[)"'\]]*(?:\s+(?=[A-Z0-9"'(])|\s*\n)/;

/** Reset the .msg-speak button that was highlighted while playing. */
function _resetSpeakBtn() {
  if (speakingBtn) {
    speakingBtn.classList.remove('speaking');
    speakingBtn.textContent = '🔊';
    speakingBtn = null;
  }
}

/** Highlight `btn` as the active speaker (⏹). */
function _setSpeakBtnActive(btn) {
  if (!btn) return;
  _resetSpeakBtn();
  speakingBtn = btn;
  btn.classList.add('speaking');
  btn.textContent = '⏹';
}

/**
 * Stop ALL TTS playback: abandon the in-flight item, clear every chat's queue
 * and streaming session, and reset the speaker button. Called by the TTS
 * toggle (off) and the per-bubble "click again to stop".
 */
function stopSpeaking() {
  ttsCurrentItem = null; // any in-flight synthesis/playback bails out
  ttsAudio.pause();
  ttsAudio.currentTime = 0;
  ttsQueues.clear();
  ttsStreamSessions.clear();
  ttsBusy = false;
  ttsPlayingChat = null;
  _resetSpeakBtn();
}

/** Finish the current item (playback ended/errored, or abandoned) and advance
 *  to the next queued item. Idempotent via the ttsBusy flag. */
function finishTtsItem() {
  if (!ttsBusy) return;
  ttsBusy = false;
  ttsPlayingChat = null;
  ttsCurrentItem = null;
  _resetSpeakBtn();
  pumpTts();
}

ttsAudio.addEventListener('ended', () => finishTtsItem());
ttsAudio.addEventListener('error', () => finishTtsItem());

/** Pick the chat whose next item should play: the ACTIVE chat first (so a
 *  background tab's speech doesn't preempt what you're looking at), else the
 *  earliest non-empty queue. Returns null when nothing is queued. */
function pickChatWithItems() {
  const act = activeChatId();
  if (act) {
    const q = ttsQueues.get(act);
    if (q && q.length) return act;
  }
  for (const [chatId, q] of ttsQueues) {
    if (q && q.length) return chatId;
  }
  return null;
}

/** If nothing is playing, start the next queued item. */
function pumpTts() {
  if (ttsBusy) return;
  const chatId = pickChatWithItems();
  if (!chatId) {
    ttsPlayingChat = null;
    return;
  }
  const q = ttsQueues.get(chatId);
  const item = q.shift();
  if (!item) return;
  ttsBusy = true;
  ttsPlayingChat = chatId;
  ttsCurrentItem = item;
  void playTtsItem(item);
}

/** Synthesize (or cache-hit) one queued item and play it. If the item is no
 *  longer the current one when an await resolves, a stop happened in flight —
 *  abandon without playing. */
async function playTtsItem(item) {
  const { text, btn, speaker } = item;
  // Fix 4: resolve the speaker's per-character voice (null = global default —
  // main resolves the chain against Settings). Cache key includes the voice.
  const voice = await resolveTtsVoiceForSpeaker(speaker);
  const cacheKey = `${voice ?? ''}\u0000${text}`;
  let dataUrl = ttsCache.get(cacheKey);
  if (!dataUrl) {
    if (btn) {
      btn.classList.add('transcribing');
      btn.textContent = '⏳';
    }
    try {
      const res = await window.assistant.speechSynthesize(text, voice || undefined);
      if (item !== ttsCurrentItem || !res?.ok || !res.audio) {
        if (btn && res?.error) showSpeechNotice(res.error); // manual click only
        finishTtsItem(); // stopped, or synthesis failed — skip this item
        return;
      }
      dataUrl = res.audio;
      cacheTts(cacheKey, dataUrl);
    } finally {
      if (btn) btn.classList.remove('transcribing');
    }
  }
  // A stop may have happened while we were synthesizing.
  if (item !== ttsCurrentItem) {
    finishTtsItem();
    return;
  }
  _setSpeakBtnActive(btn);
  try {
    ttsAudio.src = dataUrl;
    await ttsAudio.play(); // 'ended'/'error' listeners advance the queue
  } catch (e) {
    showSpeechNotice(`Playback failed: ${e?.message ?? e}`);
    finishTtsItem();
  }
}

/** Queue speakable text for a chat (skips empty / [PASS]). The item waits its
 *  turn in that chat's FIFO; pumpTts() starts it when the player is free. */
function enqueueSpeech(chatId, rawText, btn, speaker) {
  const plain = stripMarkdownForSpeech(rawText);
  if (!plain || isPassText(plain) || isToolUseNoteText(plain)) return;
  let q = ttsQueues.get(chatId);
  if (!q) {
    q = [];
    ttsQueues.set(chatId, q);
  }
  // Fix 4: carry the speaker so playback can resolve their per-character voice.
  q.push({ text: plain, btn, speaker });
  pumpTts();
}

/**
 * Speak a message on demand (the 🔊 button). Enqueues it for its chat so it
 * plays in order behind anything already queued. Clicking the ACTIVE speaker
 * icon stops playback instead.
 */
function speakMessage(text, btn, chatId, speaker) {
  if (speakingBtn === btn) {
    stopSpeaking();
    return;
  }
  enqueueSpeech(chatId, text, btn, speaker);
}

/** Add a 🔊 speaker button to a completed assistant bubble's meta line. */
function addSpeakButton(msgEl, rawText, chatId, speaker) {
  const meta = msgEl.querySelector('.msg-meta');
  if (!meta) return;
  const btn = document.createElement('button');
  btn.className = 'msg-speak';
  btn.textContent = '🔊';
  btn.title = 'Read aloud (click again to stop)';
  // Fix 4: capture the bubble's speaker for per-character voice resolution.
  const sp = speaker ?? msgEl.querySelector('.msg-agent-name')?.textContent ?? null;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    void speakMessage(rawText, btn, chatId, sp);
  });
  meta.appendChild(btn);
}

// --- Streaming auto-read: feed complete sentences into the queue --------------

/** Walk a streaming session's buffer and hand each completed sentence to the
 *  queue. Fenced code blocks are skipped (never spoken). `pos` marks how far we
 *  have consumed; the trailing incomplete sentence stays buffered until more
 *  text arrives or the stream ends. */
function ttsStreamScan(session) {
  let guard = 0;
  while (guard++ < 5000) {
    const rest = session.buf.slice(session.pos);
    if (!rest) break;

    if (session.inFence) {
      const closeIdx = rest.indexOf(session.fence);
      if (closeIdx === -1) return; // still inside the block — wait for more
      session.pos += closeIdx + session.fence.length;
      session.inFence = false;
      session.fence = null;
      continue;
    }

    const sentMatch = SENTENCE_RE.exec(rest);
    const fenceMatch = /(?:^|\n)[ \t]*(```|~~~)/.exec(rest);
    const sentIdx = sentMatch ? sentMatch.index : Infinity;
    const fenceIdx = fenceMatch
      ? fenceMatch.index + (fenceMatch[0].length - fenceMatch[1].length)
      : Infinity;

    if (sentIdx < fenceIdx) {
      const end = sentMatch.index + sentMatch[0].length; // offset within `rest`
      enqueueSpeech(session.chatId, rest.slice(0, end), null, session.speaker);
      session.pos += end;
      continue;
    }
    if (fenceIdx !== Infinity) {
      // Flush any prose before the fence, then skip the whole block.
      if (fenceIdx > 0) enqueueSpeech(session.chatId, rest.slice(0, fenceIdx), null, session.speaker);
      session.inFence = true;
      session.fence = fenceMatch[1];
      session.pos += fenceIdx + fenceMatch[1].length;
      continue;
    }
    return; // no boundary or fence yet — wait for more text
  }
}

/** Called by ChatView on each streaming delta (auto-read only). Buffers the
 *  raw text and feeds any completed sentences to this chat's queue. */
window.__ttsOnDelta = (chatId, text, speaker) => {
  if (!ttsEnabled || !ttsAutoRead) return;
  let s = ttsStreamSessions.get(chatId);
  if (!s) {
    s = { chatId, buf: '', pos: 0, inFence: false, fence: null, speaker: null };
    ttsStreamSessions.set(chatId, s);
  }
  // Fix 4: remember the stream's speaker (set on the first delta that carries
  // one) so every enqueued sentence resolves the right per-character voice.
  if (speaker && !s.speaker) s.speaker = speaker;
  s.buf += text;
  ttsStreamScan(s);
};

/** Called by ChatView when a streaming bubble finalizes. Flushes any remaining
 *  buffered text (unless it's a [PASS] turn), drops the session, and settles a
 *  manual re-read 🔊 button on the finalized bubble. */
window.__ttsOnStreamEnd = (chatId, msgEl, rawText, speaker) => {
  const s = ttsStreamSessions.get(chatId);
  const sp = s?.speaker ?? speaker ?? null; // Fix 4: the stream's speaker
  if (s) {
    const rem = s.buf.slice(s.pos);
    ttsStreamSessions.delete(chatId);
    if (rem && !isPassText(rawText)) enqueueSpeech(chatId, rem, null, sp);
  }
  if (ttsEnabled && msgEl && !isPassText(rawText) && !msgEl.querySelector('.msg-speak')) {
    addSpeakButton(msgEl, rawText, chatId, sp);
  }
  pumpTts();
};

/** Called by ChatView when a task ends WITHOUT completing (error/stopped/
 *  max-steps): drop that chat's streaming session + queued speech so a half-
 *  generated message isn't read aloud. */
window.__ttsStopChat = (chatId) => {
  ttsStreamSessions.delete(chatId);
  const q = ttsQueues.get(chatId);
  if (q) q.length = 0;
  if (ttsPlayingChat === chatId) {
    // This chat's item is in flight — stop it and let the queue advance.
    ttsAudio.pause();
    ttsCurrentItem = null;
    finishTtsItem();
  } else {
    pumpTts();
  }
};



/**
 * Toggle TTS on/off (the 🔊 button). Enabling with no engine configured
 * defaults to 'local' (local-first). Disabling is UI-only: the provider
 * setting is preserved so re-enabling restores the same engine.
 */
/** Reflect the global TTS state onto every view's 🔊 button (P1.5). */
function updateTtsButtons() {
  const title = ttsEnabled ? 'Text-to-speech: on (click to disable)' : 'Text-to-speech: off (click to enable)';
  for (const btn of document.querySelectorAll('button#btn-tts')) {
    btn.classList.toggle('on', ttsEnabled);
    btn.title = title;
  }
}

async function setTtsEnabled(on) {
  ttsEnabled = on;
  updateTtsButtons();
  if (!on) stopSpeaking();
  try {
    // Phase 2: the speech form moved to the settings window, so the
    // provider is read from config (the single source of truth). Enabling
    // picks the currently-selected engine (defaulting to 'local' —
    // local-first); disabling sets it to 'off'.
    const cfg = await window.assistant.configGet();
    const current = cfg?.speech?.tts?.provider;
    const provider = on ? (current && current !== 'off' ? current : 'local') : 'off';
    await window.assistant.configSet({ speech: { tts: { provider } } });
  } catch {
    /* ignore */
  }
}

// P1.5: wired PER VIEW by ChatView._wire().
window.__speechTtsClick = (ttsBtn) => {
  void setTtsEnabled(!ttsEnabled);
};

// --- Speech notices (brief status-bar messages) -------------------------------
// P1.5: the status bar is per-view — surface the notice on the ACTIVE view's
// bar (its own timer hides it when that chat goes idle).

let speechNoticeTimer = null;
function showSpeechNotice(text) {
  const view = activeChatView();
  if (!view || !view.statusBar) return;
  view._setLabel(text);
  view.statusBar.classList.remove('hidden');
  if (speechNoticeTimer) clearTimeout(speechNoticeTimer);
  speechNoticeTimer = setTimeout(() => {
    if (!view.agentBusy) view.statusBar.classList.add('hidden');
  }, 6000);
}

// --- Speech: TTS state (the form moved to the settings window) --------
// The main window no longer hosts the speech form; it only needs the TTS
// on/off state (ttsEnabled / ttsAutoRead) to drive the 🔊 toggle and the
// per-bubble speaker buttons. That state is read from config at startup and
// kept in sync when the settings window saves a change (config:changed).

/** Apply the TTS on/off state from a config object to the main window. */
function applyTtsState(cfg) {
  const tts = cfg?.speech?.tts ?? {};
  ttsAutoRead = !!tts.autoRead;
  const on = tts.provider !== 'off';
  if (on !== ttsEnabled) {
    ttsEnabled = on;
    updateTtsButtons();
    if (!on) stopSpeaking();
  }
}

// Load the TTS state at startup.
window.assistant
  .configGet()
  .then(applyTtsState)
  .catch(() => {});

// Phase 2: live-apply UI + speech settings when the settings window
// saves a change. (The agent + LLMClient re-read the config fresh, so LLM /
// agent / context / autonomous changes need no signal here.)
window.assistant.onConfigChanged((cfg) => {
  applyTtsState(cfg);
  // Thinking display mode.
  const mode = cfg?.ui?.thinkingDisplay === 'window' ? 'window' : 'bubble';
  setThinkingDisplayMode(mode);
  // Avatars (bubble fallbacks only — editing moved to the Agents panel).
  avatarUser = cfg?.ui?.avatarUser || '';
  avatarAssistant = cfg?.ui?.avatarAssistant || '';
  refreshChatAvatars();
});


// ---------- Phase 5: chat list + restored history ----------
// The chat list is a small panel above the input row (toggled by the 🗂
// button or File → Open Chat…). It lists past chats (most recent first);
// clicking a row opens that chat (main restores the agent's history and
// sends chat:opened, which we render here). A fresh chat (chat:opened with
// chat === null) clears the visible chat.
//
// Restored history rendering: user/assistant text bubbles (Markdown), tool
// entries (call + result), and attachment thumbnails. Image parts keep their
// data URLs in the message content; when an image was evicted from context
// (placeholder text), the thumbnail is rehydrated from the durable
// attachments/<id>/meta.json preview (passed in as `previews`).

/** Format a chat-list date (e.g. "Nov 3, 2:41 PM" or "Yesterday"). */
function formatChatDate(ts) {
  const d = new Date(ts);
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const time = `${hh}:${mm}`;
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return time;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return `Yesterday ${time}`;
  const month = d.toLocaleString('en', { month: 'short' });
  return `${month} ${d.getDate()}, ${time}`;
}

/**
 * Multi-agent (Phase 4): the active agents for a chat row. A
 * spawned (group) chat shows its participants (avatars + names); a closed
 * spawned chat gets a "closed" badge; a single-agent chat shows the main
 * agent. Returns an array of { name, closed } for display.
 */
function chatRowAgents(chat) {
  const isSpawned = !!chat.spawnedBy;
  const names =
    chat.participants && chat.participants.length
      ? chat.participants.map(participantDisplayName)
      : [MAIN_AGENT_POOL_NAME];
  return { names, isSpawned, closed: !!chat.closed };
}

/** Render the chat list rows (most recent first; `activeId` highlighted). */
function renderChatList(chats, activeId) {
  chatListItemsEl.innerHTML = '';
  if (!chats.length) {
    const empty = document.createElement('div');
    empty.className = 'chat-list-empty';
    empty.textContent = 'No past chats yet.';
    chatListItemsEl.appendChild(empty);
    return;
  }
  for (const chat of chats) {
    const isActive = chat.id === activeId;
    const row = document.createElement('div');
    row.className =
      'chat-list-row' + (isActive ? ' active' : '') + (chat.closed ? ' closed' : '');

    // Title line: title + (current badge) + date + delete.
    const top = document.createElement('div');
    top.className = 'chat-list-row-top';
    const title = document.createElement('span');
    title.className = 'chat-list-title';
    title.textContent = chat.title || 'New chat';
    title.title = chat.title || 'New chat';
    top.appendChild(title);
    if (isActive) {
      const cur = document.createElement('span');
      cur.className = 'chat-list-current';
      cur.textContent = 'current';
      top.appendChild(cur);
    }
    if (chat.closed) {
      const closed = document.createElement('span');
      closed.className = 'chat-list-closed';
      closed.textContent = 'closed';
      top.appendChild(closed);
    }
    const date = document.createElement('span');
    date.className = 'chat-list-date';
    date.textContent = formatChatDate(chat.updatedAt);
    top.appendChild(date);
    const del = document.createElement('button');
    del.className = 'chat-list-delete';
    del.textContent = '✕';
    del.title = 'Delete chat';
    del.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete chat "${chat.title || 'New chat'}"?`)) return;
      await window.assistant.chatDelete(chat.id);
      // P1.5: main handles the aftermath — it sends `chat-deleted` (the tab is
      // dropped by routeUIEvent) and, if the deleted chat was active, opens
      // the next most-recent chat (or a fresh one) via `chat:opened`.
      openChatList(); // re-fetch + re-render
    });
    top.appendChild(del);
    row.appendChild(top);

    // Agents line: avatars + names (multi-agent / spawned) + a "group" tag.
    const info = chatRowAgents(chat);
    const agents = document.createElement('div');
    agents.className = 'chat-list-agents';
    if (info.isSpawned) {
      const tag = document.createElement('span');
      tag.className = 'chat-list-group-tag';
      tag.textContent = 'group';
      agents.appendChild(tag);
    }
    for (const name of info.names) {
      const chip = document.createElement('span');
      chip.className = 'chat-list-agent';
      chip.title = name;
      chip.appendChild(agentAvatarEl(name));
      const nm = document.createElement('span');
      nm.className = 'chat-list-agent-name';
      nm.textContent = name;
      chip.appendChild(nm);
      agents.appendChild(chip);
    }
    row.appendChild(agents);

    row.addEventListener('click', () => {
      // P1.5: an already-open chat just activates its existing tab; otherwise
      // fetch it (chatOpen sets main's currentChat + loads its history) and
      // create the tab from the payload.
      const existing = getChatView(chat.id);
      if (existing) {
        // Issue 5: the tab may be HIDDEN (leaf ✕ / Window menu) — activate()
        // is a no-op for hidden panels, so show it first.
        if (!Panels.isVisible(existing.panelId)) Panels.show(existing.panelId);
        Panels.activate(existing.panelId);
        return;
      }
      window.assistant.chatOpen(chat.id).then((res) => {
        if (!res) {
          showSpeechNotice(`Could not open chat "${chat.title}".`);
          return;
        }
        createChatTab(res.chat.id, res.chat, res.previews || null);
      });
    });
    chatListItemsEl.appendChild(row);

    // Terminal approval rework (spec §6): render the pending-approvals badge
    // for this chat (if any). The badge shows each deferred request with its
    // FULL command + cwd and four buttons (Allow, Deny, Always, Never).
    renderPendingApprovalsBadge(chat.id, chatListItemsEl);
  }
}

/**
 * Refresh the chat list (fetch + render). Called when the Chats tab is shown
 * (onActivate), after a chat is opened/created/deleted, and on title changes.
 * The agent pool is loaded first so the per-agent avatars resolve (not just
 * initial fallbacks).
 */
async function openChatList() {
  await ensureAgentPool();
  try {
    const chats = await window.assistant.chatList();
    renderChatList(chats, activeChatId());
  } catch {
    chatListItemsEl.innerHTML = '';
    const err = document.createElement('div');
    err.className = 'chat-list-empty';
    err.textContent = 'Failed to load the chat list.';
    chatListItemsEl.appendChild(err);
  }
}

/** Show + activate the Chats tab (the 🗂 button / File → Open Chat…). */
function showChatsTab() {
  if (!Panels.isVisible('chats')) Panels.show('chats');
  Panels.activate('chats');
  openChatList();
}

// P1.5: the old list header buttons (🗂 / ✕) are gone — the Chats tab is
// opened from the File menu (onChatShowList below) and closed via its dock
// tab's ✕ (Panels handles that). The 🗂 button ref + closeChatList() no
// longer exist.
btnChatNew.addEventListener('click', () => {
  // main creates the chat + sends chat:opened → applyChatOpened opens the tab.
  void window.assistant.chatNew();
  openChatList();
});
// File → Open Chat… (menu.ts) sends this.
window.assistant.onChatShowList(showChatsTab);

/**
 * Extract the plain text of a ChatMessage's content (string or ContentPart[]).
 * For parts, joins the text parts (skipping image_url parts).
 */
function messageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n');
  }
  return '';
}

// P1.5: restored-message rendering (user / assistant / tool entries) now
// lives in ChatView._renderRestored* (chat-view.js) — each view renders into
// its own cloned messagesEl. Kept here: messageText() (shared helper).

// ---------- Item 17: edit / delete chat bubbles ----------
// Hovering a user/assistant/system bubble shows Edit + Delete actions.
//  • Edit: the bubble's body becomes a textarea; Save sends the new text to
//    the main process (chat:edit-message), which updates the stored history
//    (what the LLM sees next turn — the LLM is NOT re-run) and persists.
//  • Delete: removes the message from the stored history (chat:delete-message).
// Bubbles carry their message id in data-msg-id: restored bubbles get it
// directly; live bubbles get it via reconcileMessageIds() (a lightweight
// role+name+text signature match against chat:current, which the renderer
// already fetches on task-done). Bubbles without an id (ephemeral pass
// notices, in-progress streaming) get no controls.

/** Add the hover Edit/Delete controls to a bubble (no-op without a msg id). */
function attachMsgControls(el) {
  if (!el || el.querySelector(':scope > .msg-actions')) return;
  const actions = document.createElement('div');
  actions.className = 'msg-actions';
  const editBtn = document.createElement('button');
  editBtn.className = 'msg-action-edit';
  editBtn.title = 'Edit message';
  editBtn.textContent = '✎';
  editBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    startEditMessage(el);
  });
  const delBtn = document.createElement('button');
  delBtn.className = 'msg-action-delete';
  delBtn.title = 'Delete message';
  delBtn.textContent = '🗑';
  delBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    deleteMessage(el);
  });
  actions.appendChild(editBtn);
  actions.appendChild(delBtn);
  el.appendChild(actions);
}

/** The chat id a bubble belongs to (its view root is tagged `el._chatView`). */
function chatIdOfBubble(el) {
  const root = el.closest('.chat-view');
  return root && root._chatView ? root._chatView.chatId : null;
}

/** Turn a bubble's body into a textarea; Save/Cancel act on the result. */
function startEditMessage(el) {
  if (!el.dataset.msgId || el.classList.contains('editing')) return;
  const chatId = chatIdOfBubble(el);
  if (!chatId) return;
  const body = el.querySelector('.msg-body');
  if (!body) return;
  const original = body.innerText;
  el.classList.add('editing');
  const ta = document.createElement('textarea');
  ta.className = 'msg-edit-textarea';
  ta.value = original;
  ta.rows = Math.max(2, Math.min(12, original.split('\n').length + 1));
  body.replaceWith(ta);
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
  const row = document.createElement('div');
  row.className = 'msg-edit-actions';
  const saveBtn = document.createElement('button');
  saveBtn.textContent = 'Save';
  const cancelBtn = document.createElement('button');
  cancelBtn.textContent = 'Cancel';
  row.appendChild(saveBtn);
  row.appendChild(cancelBtn);
  ta.after(row);
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    if (save) {
      const text = ta.value;
      // Restore the body element (re-rendered with the new text).
      const newBody = document.createElement('div');
      newBody.className = 'msg-body';
      ta.replaceWith(newBody);
      row.remove();
      el.classList.remove('editing');
      renderMarkdownInto(newBody, text);
      void window.assistant
        .chatEditMessage(chatId, el.dataset.msgId, text)
        .then((ok) => {
          if (!ok) {
            // Not the current chat / message gone — revert the display.
            renderMarkdownInto(newBody, original);
          }
        })
        .catch(() => {});
    } else {
      const newBody = document.createElement('div');
      newBody.className = 'msg-body';
      ta.replaceWith(newBody);
      row.remove();
      el.classList.remove('editing');
      renderMarkdownInto(newBody, original);
    }
  };
  saveBtn.addEventListener('click', () => finish(true));
  cancelBtn.addEventListener('click', () => finish(false));
  ta.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
      ev.preventDefault();
      finish(true);
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      finish(false);
    }
  });
}

/** Delete a bubble's message from the stored history. */
function deleteMessage(el) {
  if (!el.dataset.msgId) return;
  const chatId = chatIdOfBubble(el);
  if (!chatId) return;
  if (!confirm('Delete this message from the chat history?')) return;
  const id = el.dataset.msgId;
  void window.assistant
    .chatDeleteMessage(chatId, id)
    .then((ok) => {
      if (ok) el.remove();
    })
    .catch(() => {});
}

/**
 * Stamp data-msg-id onto a view's live bubbles by matching them against the
 * persisted history (role + name + text signature, in order). Called after
 * each task completes for that chat (the caller fetches it via chat:get —
 * read-only, so background tabs reconcile without stealing activation).
 * Bubbles that match nothing (ephemeral notices) are left without an id.
 */
function reconcileMessageIds(view, chat) {
  if (!view || !view.messagesEl || !chat || chat.id !== view.chatId) return;
  // Build the signature list from the persisted history (user +
  // assistant text messages, in order).
  const sigs = [];
  for (const m of chat.messages || []) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    // Silent per-turn tool-use notes have no bubble — skipping them keeps the
    // signature list aligned with the rendered DOM.
    if (m.hiddenFromUI) continue;
    const text = messageText(m.content);
    sigs.push({ id: m.id, role: m.role, name: m.name || '', text });
  }
  // Walk the DOM bubbles in order, consuming matching signatures.
  {
      const bubbles = Array.from(
        view.messagesEl.querySelectorAll('.msg.user, .msg.assistant, .msg.system-notice')
      );
      let si = 0;
      for (const b of bubbles) {
        if (b.dataset.msgId) continue; // already stamped (restored)
        const body = b.querySelector('.msg-body');
        if (!body) continue;
        const text = body.innerText;
        const isUser = b.classList.contains('user');
        const nameEl = b.querySelector('.msg-agent-name');
        const name = nameEl ? nameEl.textContent : '';
        // Find the next unconsumed signature with the same role/name/text.
        for (let k = si; k < sigs.length; k++) {
          const s = sigs[k];
          const sRole = s.role === 'user' ? 'user' : 'assistant';
          if (sRole !== (isUser ? 'user' : 'assistant')) continue;
          if (sRole === 'assistant' && s.name !== name) continue;
          if (s.text !== text) continue;
          b.dataset.msgId = s.id;
          attachMsgControls(b);
          si = k + 1;
          break;
        }
      }
  }
}

// The main process confirms an edit/delete — update/remove the bubble in its
// own view (background tabs included).
window.assistant.onChatMessageUpdated((p) => {
  const view = getChatView(p.chatId);
  if (!view || !view.messagesEl) return;
  const el = view.messagesEl.querySelector(`.msg[data-msg-id="${p.messageId}"]`);
  if (!el) return;
  const body = el.querySelector('.msg-body');
  if (body) renderMarkdownInto(body, p.text);
});
window.assistant.onChatMessageDeleted((p) => {
  const view = getChatView(p.chatId);
  if (!view || !view.messagesEl) return;
  const el = view.messagesEl.querySelector(`.msg[data-msg-id="${p.messageId}"]`);
  if (el) el.remove();
});

/**
 * Handle a chat:opened event (startup open-mode, File → Open Chat…, a
 * chat-list row, or File → New Chat). Main always sends a real ChatMeta with
 * an id (fresh chats are created in main too), so this simply opens/activates
 * the tab for it. P1.5: the per-chat DOM + state live in the ChatView.
 */
function applyChatOpened(p) {
  const chat = p?.chat ?? null;
  if (!chat || !chat.id) return;
  createChatTab(chat.id, chat, p.previews || null);
  // Multi-agent (task system): the open chat changed — its task list (per-chat,
  // item 22/D2) differs. Refresh the Tasks panel if it has loaded (a brand-new
  // chat has a clean empty list; an in-chat rotation keeps its list).
  if (taskPanelLoaded) refreshTaskPanel();
  // Refresh the list if the Chats tab is visible (titles/order may have
  // changed).
  refreshChatList();
}

window.assistant.onChatOpened(applyChatOpened);
// The renderer may load after the startup chat:opened send — query it.
window.assistant
  .chatCurrent()
  .then(applyChatOpened)
  .catch(() => {});

// Phase 5: a chat's title was agent-generated (arrives after the
// task-done refresh, since the LLM call is fire-and-forget). Re-title its tab
// and refresh the list if it is open so the new title shows up live.
window.assistant.onChatTitleChanged((p) => {
  setChatTabTitle(p.id, p.title);
  refreshChatList();
});
