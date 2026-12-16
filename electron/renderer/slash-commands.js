// slash-commands.js — Item 16 (D3): local UI slash commands for the chat input.
//
// Typing "/" at the start of a line in a chat's input opens a per-tab
// autocomplete menu (the ChatView builds it, mirroring the @-menu UX:
// ArrowUp/Down highlight, Tab/Enter select, Escape dismiss). Selecting a
// command RUNS IT IMMEDIATELY against that chat — the text is never sent to
// the LLM as a message. Each command is a local UI action wired to existing
// IPC/panels:
//
//   /tasks   -> toggle the Tasks panel (this chat's list, task:list)
//   /timers  -> toggle the Timers panel (pending countdowns, timers:list)
//   /time    -> show the current local time as a system notice (renderer-local;
//               there is no existing time display in the UI, so a short system
//               line is the least intrusive option — nothing is sent to the LLM)
//   /context -> show this chat's context usage (last context-usage values kept
//               by the ChatView) + focus the Context panel
//   /agents  -> open/focus the Agents (character management) panel
//   /chats   -> activate the Previous Chats list panel
//
// The registry is trivially extensible: add an entry to SLASH_COMMANDS.
// `view` is the ChatView of the tab that triggered the command. This file is a
// classic script loaded BEFORE chat-view.js; its entries only execute at call
// time, so renderer.js globals (Panels, openChatList, fmtTokens) are resolved
// then.

(function () {
  'use strict';

  /** Show a dockable panel if it is hidden, then focus its tab. */
  function activatePanel(id) {
    if (!window.Panels) return;
    if (!window.Panels.isVisible(id)) window.Panels.show(id);
    window.Panels.activate(id);
  }

  /** Toggle a dockable panel: hide it when visible, otherwise show + focus. */
  function togglePanel(id) {
    if (!window.Panels) return;
    if (window.Panels.isVisible(id)) {
      window.Panels.hide(id);
    } else {
      activatePanel(id);
    }
  }

  const SLASH_COMMANDS = [
    {
      name: 'tasks',
      description: "Toggle this chat's task list panel",
      run(view) {
        togglePanel('tasks');
      },
    },
    {
      name: 'timers',
      description: 'Toggle the timers panel (pending countdowns)',
      run(view) {
        togglePanel('timers');
      },
    },
    {
      name: 'time',
      description: 'Show the current local time',
      run(view) {
        const now = new Date();
        const date = now.toLocaleDateString(undefined, {
          weekday: 'long',
          year: 'numeric',
          month: 'short',
          day: 'numeric',
        });
        const time = now.toLocaleTimeString(undefined, {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        });
        view._addSystemNotice(`🕐 Current local time: ${date}, ${time}`);
      },
    },
    {
      name: 'context',
      description: 'Show context usage for this chat',
      run(view) {
        const u = view.lastContextUsage;
        if (u && u.max > 0) {
          const pct = Math.min(100, Math.round((u.used / u.max) * 100));
          view._addSystemNotice(
            `📦 Context: ${fmtTokens(u.used)} / ${fmtTokens(u.max)} tokens (${pct}% used)`
          );
        } else {
          view._addSystemNotice('📦 No context usage recorded for this chat yet (send a message first).');
        }
        activatePanel('context');
      },
    },
    {
      name: 'agents',
      description: 'Open the agents / characters management panel',
      run(view) {
        activatePanel('agents');
      },
    },
    {
      name: 'chats',
      description: 'Open the Previous Chats list',
      run(view) {
        activatePanel('chats');
        if (typeof openChatList === 'function') openChatList();
      },
    },
  ];

  window.SLASH_COMMANDS = SLASH_COMMANDS;
})();
