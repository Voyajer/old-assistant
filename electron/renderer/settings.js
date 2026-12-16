// Phase 2: the settings window logic.
//
// A schema-driven form over the full AppConfig. Each section (LLM, Agent,
// Context, Chats, Skills, MCP, MCP Host, Speech, UI, Character, Setup) is
// bound to a config.json path and saved via the existing config:set IPC
// (deep-merge + persist). The window reuses the main window's preload, so
// every IPC channel is available.
//
// Conventions:
//  - Number fields that are left empty are omitted from the patch (so the
//    provider's defaults / auto-detection apply). This is what makes the LLM
// sampling params "only send the ones that are set".
//  - Each section has its own Save button; saving one section does not touch
//    the others. A status line shows Saved ✓ / Failed.
//  - Changes persist to config.json immediately. The main window picks up
//    LLM/agent/context/autonomous changes live (the agent + LLMClient re-read
//    the config fresh); UI/speech/character changes apply on the main
//    window's next start (or live where the main window already re-reads).

const $ = (id) => document.getElementById(id);

// --- Helpers -----------------------------------------------------------------

/** Read a number input; return a finite number or null (empty/invalid). */
function numOrNull(el) {
  const v = el.value.trim();
  if (v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Read a text input; return the trimmed string ('' when empty). */
function txt(el) {
  return el.value.trim();
}

/** Parse a comma/space-separated list of tool names. */
function parseList(el) {
  return el.value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Show a transient status message on a section's status line. */
function flashStatus(section, ok, msg) {
  const el = document.querySelector(`.settings-save-status[data-status="${section}"]`);
  if (!el) return;
  el.textContent = msg || (ok ? 'Saved ✓' : 'Failed');
  el.className = 'settings-save-status ' + (ok ? 'ok' : 'err');
  clearTimeout(flashStatus._t?.[section]);
  flashStatus._t = flashStatus._t || {};
  flashStatus._t[section] = setTimeout(() => {
    el.textContent = '';
    el.className = 'settings-save-status';
  }, 2500);
}

/** Persist a config patch; return true on success. */
async function savePatch(section, patch) {
  try {
    const ok = await window.assistant.configSet(patch);
    flashStatus(section, !!ok);
    return !!ok;
  } catch (e) {
    flashStatus(section, false, `Failed: ${e?.message ?? e}`);
    return false;
  }
}

// --- Navigation ---------------------------------------------------------------

const navItems = [...document.querySelectorAll('.settings-nav-item')];
const pages = [...document.querySelectorAll('.settings-section-page')];

function showSection(id) {
  for (const n of navItems) n.classList.toggle('active', n.dataset.section === id);
  for (const p of pages) p.classList.toggle('active', p.id === `section-${id}`);
}

for (const n of navItems) {
  n.addEventListener('click', () => showSection(n.dataset.section));
}

// --- Close button -------------------------------------------------------------

$('btn-settings-close').addEventListener('click', () => {
  window.assistant.settingsClose().catch(() => {});
});

// --- LLM ---------------------------------------------------------------------

const llmProviderSel = $('llm-provider');

/** Populate the provider dropdown from the main process (single source of truth). */
async function loadProviders() {
  try {
    const providers = await window.assistant.providersList();
    llmProviderSel.innerHTML = '';
    for (const p of providers) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.displayName;
      opt.dataset.defaultBaseUrl = p.defaultBaseUrl;
      llmProviderSel.appendChild(opt);
    }
  } catch {
    /* leave the dropdown empty; the user can still type a baseUrl */
  }
}

// When the provider changes, fill in the default baseUrl if the current one is
// empty or matches a DIFFERENT provider's default (so switching lmstudio→ollama
// updates the URL, but a user-customized URL is left alone).
llmProviderSel.addEventListener('change', () => {
  const opt = llmProviderSel.selectedOptions[0];
  if (!opt) return;
  const baseUrl = $('llm-baseurl');
  const current = baseUrl.value.trim();
  const isDefaultOfAnother = [...llmProviderSel.options].some(
    (o) => o !== opt && o.dataset.defaultBaseUrl && o.dataset.defaultBaseUrl === current
  );
  if (!current || isDefaultOfAnother) {
    baseUrl.value = opt.dataset.defaultBaseUrl || '';
  }
  refreshLlmModels();
});

// --- LLM model listing (OpenAI-compatible /v1/models) -------------------------

const llmModelInput = $('llm-model');
const llmModelsList = $('llm-models-list');
const llmModelsStatus = $('llm-models-status');

/**
 * Fetch the model list from the configured endpoint and populate the datalist.
 * Probes the CURRENT field values (unsaved) by passing an llm override to the
 * main process, so the user can point at a server before hitting Save.
 * Best-effort: failures show in the status span, never block saving.
 */
async function refreshLlmModels() {
  llmModelsStatus.textContent = 'loading…';
  try {
    const override = {
      llm: {
        provider: llmProviderSel.value,
        baseUrl: $('llm-baseurl').value.trim(),
        apiKey: $('llm-apikey').value.trim(),
      },
    };
    const res = await window.assistant.llmModels(override);
    if (res?.ok && Array.isArray(res.models)) {
      llmModelsList.innerHTML = '';
      for (const m of res.models) {
        const opt = document.createElement('option');
        opt.value = m.id;
        if (m.contextLength) opt.label = `${(m.contextLength / 1024).toFixed(0)}k ctx`;
        llmModelsList.appendChild(opt);
      }
      llmModelsStatus.textContent = `${res.models.length} model(s)`;
    } else {
      llmModelsList.innerHTML = '';
      llmModelsStatus.textContent = res?.error || 'no models';
    }
  } catch (e) {
    llmModelsStatus.textContent = e?.message || 'failed to load models';
  }
}

$('btn-llm-loadmodels').addEventListener('click', refreshLlmModels);

function loadLlm(cfg) {
  const llm = cfg.llm ?? {};
  llmProviderSel.value = llm.provider || 'custom';
  $('llm-baseurl').value = llm.baseUrl || '';
  $('llm-apikey').value = llm.apiKey || '';
  $('llm-model').value = llm.model || '';
  $('llm-contextwindow').value = llm.contextWindow ?? '';
  $('llm-temperature').value = llm.temperature ?? '';
  $('llm-presencepenalty').value = llm.presencePenalty ?? '';
  $('llm-frequencypenalty').value = llm.frequencyPenalty ?? '';
  $('llm-maxtokens').value = llm.maxTokens ?? '';
  $('llm-topp').value = llm.topP ?? '';
}

function saveLlm() {
  const patch = {
    llm: {
      provider: llmProviderSel.value,
      baseUrl: txt($('llm-baseurl')),
      apiKey: txt($('llm-apikey')),
      model: txt($('llm-model')),
    },
  };
  const cw = numOrNull($('llm-contextwindow'));
  if (cw !== null) patch.llm.contextWindow = cw;
  const temp = numOrNull($('llm-temperature'));
  if (temp !== null) patch.llm.temperature = temp;
  const pp = numOrNull($('llm-presencepenalty'));
  if (pp !== null) patch.llm.presencePenalty = pp;
  const fp = numOrNull($('llm-frequencypenalty'));
  if (fp !== null) patch.llm.frequencyPenalty = fp;
  const mt = numOrNull($('llm-maxtokens'));
  if (mt !== null) patch.llm.maxTokens = mt;
  const tp = numOrNull($('llm-topp'));
  if (tp !== null) patch.llm.topP = tp;
  return savePatch('llm', patch);
}

// --- Agent -------------------------------------------------------------------

function loadAgent(cfg) {
  const a = cfg.agent ?? {};
  $('agent-maxsteps').value = a.maxSteps ?? 25;
  $('agent-tooltimeout').value = a.toolTimeoutMs ?? 60000;
  // D9 (item 27): global approval wait (seconds); a config.json without the key
  // loads with the default via deepMerge, but fall back here too for safety.
  $('agent-approvalwait').value = a.approvalWaitSeconds ?? 120;
  // Terminal approval rework (spec §7): what an expired countdown does + the
  // pending-queue caps. The legacy approvalTimeoutMs key is gone.
  $('agent-approvalontimeout').value = a.approvalOnTimeout ?? 'defer';
  $('agent-pendingexpiry').value = a.pendingExpiryHours ?? 24;
  $('agent-maxpending').value = a.maxPendingApprovals ?? 10;
  $('agent-autonomous').checked = !!a.autonomousMode;
  $('agent-autonomous-kinds').value = (a.autonomousToolKinds ?? []).join(', ');
  toggleAutonomousFields();
}

function toggleAutonomousFields() {
  const on = $('agent-autonomous').checked;
  $('agent-autonomous-kinds').disabled = !on;
}

$('agent-autonomous').addEventListener('change', toggleAutonomousFields);

$('btn-load-tools').addEventListener('click', async () => {
  const hint = $('tools-hint');
  try {
    // Item 11/19: toolsList now returns { name, description, gated } objects.
    const tools = await window.assistant.toolsList();
    hint.textContent = tools.length
      ? `Available: ${tools.map((t) => t.name).join(', ')}`
      : 'No tools registered yet.';
  } catch {
    hint.textContent = 'Could not load the tool list.';
  }
});

function saveAgent() {
  const patch = {
    agent: {
      maxSteps: numOrNull($('agent-maxsteps')) ?? 25,
      toolTimeoutMs: numOrNull($('agent-tooltimeout')) ?? 60000,
      // D9 (item 27): global approval wait in seconds (minimum a tool can ask for).
      approvalWaitSeconds: Math.max(1, Math.floor(numOrNull($('agent-approvalwait')) ?? 120)),
      // Terminal approval rework (spec §7): expiry behavior + pending caps.
      approvalOnTimeout: $('agent-approvalontimeout').value === 'deny' ? 'deny' : 'defer',
      pendingExpiryHours: Math.max(1, Math.floor(numOrNull($('agent-pendingexpiry')) ?? 24)),
      maxPendingApprovals: Math.max(1, Math.floor(numOrNull($('agent-maxpending')) ?? 10)),
      autonomousMode: $('agent-autonomous').checked,
      autonomousToolKinds: $('agent-autonomous').checked ? parseList($('agent-autonomous-kinds')) : [],
    },
  };
  return savePatch('agent', patch);
}

// --- Context -----------------------------------------------------------------

function loadContext(cfg) {
  const c = cfg.context ?? {};
  $('context-strategy').value = c.strategy || 'cascade';
  $('context-warntreshold').value = c.warnThreshold ?? 0.8;
  $('context-summarizekeep').value = c.summarizeKeepRecent ?? 6;
  $('context-imageevictkeep').value = c.imageEvictKeepRecent ?? 4;
  // Shared context-budget ledger (plans/shared-context-ledger.md).
  $('context-pooltokens').value = c.poolTokens ?? 262144;
  $('context-condensethreshold').value = c.condenseThreshold ?? 220000;
  $('context-reservedoutput').value = c.reservedOutputTokens ?? 4096;
  const lim = c.imageLimit ?? {};
  $('context-imagelimit-enabled').checked = !!lim.enabled;
  $('context-imagelimit-mode').value = lim.mode === 'size' ? 'size' : 'count';
  $('context-imagelimit-value').value = lim.value ?? 8;
  toggleImageLimitFields();
}

function toggleImageLimitFields() {
  const on = $('context-imagelimit-enabled').checked;
  $('context-imagelimit-mode').disabled = !on;
  $('context-imagelimit-value').disabled = !on;
  applyImageLimitPlaceholder();
}

function applyImageLimitPlaceholder() {
  const size = $('context-imagelimit-mode').value === 'size';
  $('context-imagelimit-value').placeholder = size ? 'max MB' : 'max images';
}

$('context-imagelimit-enabled').addEventListener('change', toggleImageLimitFields);
$('context-imagelimit-mode').addEventListener('change', applyImageLimitPlaceholder);

function saveContext() {
  const patch = {
    context: {
      strategy: $('context-strategy').value,
      warnThreshold: numOrNull($('context-warntreshold')) ?? 0.8,
      summarizeKeepRecent: numOrNull($('context-summarizekeep')) ?? 6,
      imageEvictKeepRecent: numOrNull($('context-imageevictkeep')) ?? 4,
      // Shared context-budget ledger (plans/shared-context-ledger.md).
      poolTokens: numOrNull($('context-pooltokens')) ?? 262144,
      condenseThreshold: numOrNull($('context-condensethreshold')) ?? 220000,
      reservedOutputTokens: numOrNull($('context-reservedoutput')) ?? 4096,
      imageLimit: {
        enabled: $('context-imagelimit-enabled').checked,
        mode: $('context-imagelimit-mode').value === 'size' ? 'size' : 'count',
        value: numOrNull($('context-imagelimit-value')) ?? 8,
      },
    },
  };
  return savePatch('context', patch);
}

// --- Chats -------------------------------------------------------------------

function loadChats(cfg) {
  const c = cfg.chats ?? {};
  $('chats-openmode').value = c.openMode || 'most-recent';
  $('chats-defaultid').value = c.defaultChatId || '';
}

function saveChats() {
  const patch = {
    chats: {
      openMode: $('chats-openmode').value,
    },
  };
  const id = txt($('chats-defaultid'));
  if (id) patch.chats.defaultChatId = id;
  return savePatch('chats', patch);
}

// --- Skills ------------------------------------------------------------------

function loadSkills(cfg) {
  $('skills-enabled').checked = (cfg.skills ?? {}).enabled !== false;
}

function saveSkills() {
  return savePatch('skills', { skills: { enabled: $('skills-enabled').checked } });
}

// --- MCP ---------------------------------------------------------------------

let mcpServers = []; // working copy of cfg.mcp.servers

function renderMcpServers() {
  const list = $('mcp-servers-list');
  list.innerHTML = '';
  mcpServers.forEach((srv, i) => {
    const card = document.createElement('div');
    card.className = 'mcp-server-card';

    const head = document.createElement('div');
    head.className = 'mcp-server-head';
    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.placeholder = 'name';
    nameInput.value = srv.name || '';
    nameInput.addEventListener('input', () => (mcpServers[i].name = nameInput.value));
    head.appendChild(nameInput);
    const removeBtn = document.createElement('button');
    removeBtn.className = 'mcp-server-remove';
    removeBtn.textContent = 'Remove';
    removeBtn.addEventListener('click', () => {
      mcpServers.splice(i, 1);
      renderMcpServers();
    });
    head.appendChild(removeBtn);
    card.appendChild(head);

    const cmdRow = document.createElement('div');
    cmdRow.className = 'mcp-server-row';
    const cmdLabel = document.createElement('label');
    cmdLabel.textContent = 'command';
    const cmdInput = document.createElement('input');
    cmdInput.type = 'text';
    cmdInput.placeholder = 'npx';
    cmdInput.value = srv.command || '';
    cmdInput.addEventListener('input', () => (mcpServers[i].command = cmdInput.value));
    cmdRow.appendChild(cmdLabel);
    cmdRow.appendChild(cmdInput);
    card.appendChild(cmdRow);

    const argsRow = document.createElement('div');
    argsRow.className = 'mcp-server-row';
    const argsLabel = document.createElement('label');
    argsLabel.textContent = 'args';
    const argsInput = document.createElement('input');
    argsInput.type = 'text';
    argsInput.placeholder = '-y @modelcontextprotocol/server-memory (space-separated)';
    argsInput.value = (srv.args ?? []).join(' ');
    argsInput.addEventListener('input', () => {
      mcpServers[i].args = argsInput.value
        .split(' ')
        .map((s) => s.trim())
        .filter(Boolean);
    });
    argsRow.appendChild(argsLabel);
    argsRow.appendChild(argsInput);
    card.appendChild(argsRow);

    const envRow = document.createElement('div');
    envRow.className = 'mcp-server-row';
    const envLabel = document.createElement('label');
    envLabel.textContent = 'env';
    const envInput = document.createElement('input');
    envInput.type = 'text';
    envInput.placeholder = 'KEY=VALUE,KEY2=VALUE2 (optional)';
    envInput.value = Object.entries(srv.env ?? {})
      .map(([k, v]) => `${k}=${v}`)
      .join(',');
    envInput.addEventListener('input', () => {
      const env = {};
      for (const pair of envInput.value.split(',')) {
        const idx = pair.indexOf('=');
        if (idx > 0) env[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
      }
      mcpServers[i].env = env;
    });
    envRow.appendChild(envLabel);
    envRow.appendChild(envInput);
    card.appendChild(envRow);

    list.appendChild(card);
  });
}

$('btn-mcp-add').addEventListener('click', () => {
  mcpServers.push({ name: '', command: '', args: [], env: {} });
  renderMcpServers();
});

function loadMcp(cfg) {
  mcpServers = JSON.parse(JSON.stringify(cfg.mcp?.servers ?? []));
  renderMcpServers();
  $('mcp-memoryserver').value = cfg.mcp?.memoryServer || '';
}

function saveMcp() {
  // Drop servers with no name (a half-added row).
  const servers = mcpServers.filter((s) => (s.name || '').trim() !== '');
  return savePatch('mcp', {
    mcp: {
      servers,
      memoryServer: txt($('mcp-memoryserver')),
    },
  });
}

// --- MCP Host ----------------------------------------------------------------

function loadMcpHost(cfg) {
  const h = cfg.mcpHost ?? {};
  $('mcphost-enabled').checked = h.enabled !== false;
  $('mcphost-port').value = h.port ?? 8790;
  $('mcphost-token').value = h.token || '';
}

function saveMcpHost() {
  const patch = {
    mcpHost: {
      enabled: $('mcphost-enabled').checked,
      port: numOrNull($('mcphost-port')) ?? 8790,
    },
  };
  const token = txt($('mcphost-token'));
  if (token) patch.mcpHost.token = token;
  return savePatch('mcphost', patch);
}

// --- Speech ------------------------------------------------------------------

function loadSpeech(cfg) {
  const sp = cfg.speech ?? {};
  const stt = sp.stt ?? {};
  const tts = sp.tts ?? {};
  $('speech-stt-provider').value = ['off', 'local', 'openai'].includes(stt.provider) ? stt.provider : 'off';
  $('speech-stt-bin').value = stt.whisperBin || '';
  $('speech-stt-model').value = stt.whisperModel || '';
  $('speech-stt-lang').value = stt.language || '';
  $('speech-tts-provider').value = ['off', 'local', 'openai'].includes(tts.provider) ? tts.provider : 'off';
  $('speech-tts-bin').value = tts.piperBin || '';
  $('speech-tts-model').value = tts.piperModel || '';
  // Fix 4: the global default TTS voice (the select is populated async from main).
  $('speech-tts-default-voice').value = tts.defaultVoice || '';
  refreshTtsVoiceOptions();
  $('speech-tts-voice').value = tts.voice || '';
  $('speech-tts-rate').value = tts.rate ?? '';
  $('speech-tts-autoread').checked = !!tts.autoRead;
  $('speech-openai-key').value = sp.openaiApiKey || '';
  refreshSpeechStatus();
}

function renderSpeechStatusLine(el, s) {
  el.textContent = '';
  if (!s) return;
  const prefix = s.provider === 'off' ? 'off' : s.ready ? '✓ ready' : '✗ not ready';
  el.textContent = `${prefix} — ${s.detail}`;
  el.classList.toggle('ready', s.provider !== 'off' && s.ready);
  el.classList.toggle('notready', s.provider !== 'off' && !s.ready);
}

function refreshSpeechStatus() {
  window.assistant
    .speechStatus()
    .then((st) => {
      renderSpeechStatusLine($('speech-stt-status'), st?.stt);
      renderSpeechStatusLine($('speech-tts-status'), st?.tts);
    })
    .catch(() => {});
}

/** Fix 4: populate the "default TTS voice" select from main (piper .onnx
 *  models installed under <userData>/speech-models, or OpenAI's voice list),
 *  keeping whatever value is currently selected. */
async function refreshTtsVoiceOptions() {
  const sel = $('speech-tts-default-voice');
  if (!sel) return;
  const prev = sel.value;
  let voices = [];
  try {
    voices = (await window.assistant.speechVoices()) ?? [];
  } catch {
    voices = [];
  }
  sel.innerHTML = '';
  const def = document.createElement('option');
  def.value = '';
  def.textContent = '(provider default)';
  sel.appendChild(def);
  for (const v of voices) {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = v;
    sel.appendChild(o);
  }
  // A saved voice that is no longer installed stays visible (marked) so the
  // setting isn't silently lost.
  if (prev && ![...sel.options].some((o) => o.value === prev)) {
    const o = document.createElement('option');
    o.value = prev;
    o.textContent = `${prev} (not found)`;
    sel.appendChild(o);
  }
  sel.value = prev || '';
}

function saveSpeech() {
  const patch = {
    speech: {
      stt: {
        provider: $('speech-stt-provider').value,
        whisperBin: txt($('speech-stt-bin')),
        whisperModel: txt($('speech-stt-model')),
        language: txt($('speech-stt-lang')),
      },
      tts: {
        provider: $('speech-tts-provider').value,
        piperBin: txt($('speech-tts-bin')),
        piperModel: txt($('speech-tts-model')),
        defaultVoice: $('speech-tts-default-voice').value,
        voice: txt($('speech-tts-voice')),
        autoRead: $('speech-tts-autoread').checked,
      },
    },
  };
  const rate = numOrNull($('speech-tts-rate'));
  if (rate !== null) patch.speech.tts.rate = rate;
  const key = txt($('speech-openai-key'));
  if (key) patch.speech.openaiApiKey = key;
  return savePatch('speech', patch).then((ok) => {
    if (ok) refreshSpeechStatus();
    return ok;
  });
}

// --- UI ----------------------------------------------------------------------

function loadUi(cfg) {
  const ui = cfg.ui ?? {};
  $('ui-thinkingdisplay').value = ui.thinkingDisplay === 'window' ? 'window' : 'bubble';
  $('ui-contextmeter').value = ui.contextMeterPosition === 'bottom' ? 'bottom' : 'top-left';
  // The user profile picture (a data URL in ui.avatarUser, or empty = 👤).
  renderUserAvatarPreview(ui.avatarUser || '');
  // The default main character for new chats (populated from the store).
  refreshDefaultCharacterOptions(ui.defaultCharacter || '');
}

// Item 30 removed the per-AGENT avatar editing from here — those live in the
// main window's Agents panel. The USER profile picture was re-added (Fix 3):
// it is a global setting (ui.avatarUser), not a character card field.

let userAvatarDataUrl = ''; // the pending value for ui.avatarUser ('' = 👤)

function renderUserAvatarPreview(url) {
  const el = $('ui-useravatar-preview');
  if (!el) return;
  el.innerHTML = '';
  el.classList.toggle('settings-avatar-preview-empty', !url);
  if (url) {
    const img = document.createElement('img');
    img.src = url;
    img.alt = 'User avatar';
    el.appendChild(img);
  } else {
    el.textContent = '👤';
  }
}

// Pick a user profile picture via the existing avatar IPC bridge (avatarPick).
const pickUserAvatar = async () => {
  try {
    const res = await window.assistant.avatarPick();
    if (res?.ok) {
      userAvatarDataUrl = res.dataUrl;
      renderUserAvatarPreview(userAvatarDataUrl);
    } else if (res && !res.canceled) {
      flashStatus('ui', false, res.message || 'Could not read the image.');
    }
  } catch (e) {
    flashStatus('ui', false, `Failed: ${e?.message ?? e}`);
  }
};

$('btn-useravatar-pick').addEventListener('click', pickUserAvatar);
$('ui-useravatar-preview').addEventListener('click', pickUserAvatar);
$('btn-useravatar-clear').addEventListener('click', () => {
  userAvatarDataUrl = '';
  renderUserAvatarPreview('');
});

// Populate the "default character" select from the unified character store
// (charactersList), keeping a saved value that is no longer installed.
async function refreshDefaultCharacterOptions(selected) {
  const sel = $('ui-defaultcharacter');
  if (!sel) return;
  let chars = [];
  try {
    chars = (await window.assistant.charactersList()) ?? [];
  } catch {
    chars = [];
  }
  const prev = selected !== undefined ? selected : sel.value;
  sel.innerHTML = '';
  const def = document.createElement('option');
  def.value = '';
  def.textContent = '(first character in the store)';
  sel.appendChild(def);
  for (const c of chars) {
    const o = document.createElement('option');
    o.value = c.name;
    o.textContent = c.name + (c.description ? ` — ${c.description.slice(0, 40)}` : '');
    sel.appendChild(o);
  }
  if (prev && ![...sel.options].some((o) => o.value === prev)) {
    const o = document.createElement('option');
    o.value = prev;
    o.textContent = `${prev} (not found)`;
    sel.appendChild(o);
  }
  sel.value = prev || '';
}

function saveUi() {
  const patch = {
    ui: {
      thinkingDisplay: $('ui-thinkingdisplay').value,
      contextMeterPosition: $('ui-contextmeter').value,
      // Persist the user profile picture (data URL; '' = 👤) and the default
      // main character for new chats.
      avatarUser: userAvatarDataUrl,
      defaultCharacter: $('ui-defaultcharacter').value,
    },
  };
  return savePatch('ui', patch);
}

// --- Character ---------------------------------------------------------------

async function refreshCharacterInfo() {
  try {
    const info = await window.assistant.characterInfo();
    $('character-path').value = info.path || '';
    $('character-info').textContent = info.configured
      ? `Configured: ${info.path} — ${info.loaded ? 'loaded' : 'not loaded (file missing/invalid?)'}`
      : 'No card configured — the assistant runs with the default neutral persona.';
  } catch {
    /* ignore */
  }
}

$('btn-character-pick').addEventListener('click', async () => {
  try {
    const res = await window.assistant.characterPickPath();
    if (res?.ok) await refreshCharacterInfo();
  } catch {
    /* ignore */
  }
});

$('btn-character-reload').addEventListener('click', async () => {
  try {
    await window.assistant.characterReload();
    await refreshCharacterInfo();
  } catch {
    /* ignore */
  }
});

function loadCharacter() {
  return refreshCharacterInfo();
}

async function saveCharacter() {
  // The card path is the only character setting here (the card's contents are
  // edited in the main window's Character panel). Persist the path, then reload
  // the card so a manually-typed path takes effect immediately.
  const path = txt($('character-path'));
  const ok = await savePatch('character', { characterCardPath: path });
  if (ok) {
    try {
      await window.assistant.characterReload();
    } catch {
      /* the card may be missing/invalid; the info line will reflect that */
    }
    await refreshCharacterInfo();
  }
  return ok;
}

// --- Setup -------------------------------------------------------------------

async function runSetupChecks() {
  const report = $('setup-report');
  report.innerHTML = '<div class="setup-report-row"><span class="setup-report-detail">Running checks…</span></div>';
  try {
    const res = await window.assistant.setupCheck();
    report.innerHTML = '';
    for (const c of res.checks) {
      const row = document.createElement('div');
      row.className = 'setup-report-row';
      const status = document.createElement('span');
      status.className = `setup-report-status ${c.status}`;
      status.textContent = c.status.toUpperCase();
      const label = document.createElement('span');
      label.textContent = c.label;
      const detail = document.createElement('span');
      detail.className = 'setup-report-detail';
      detail.textContent = c.detail;
      row.appendChild(status);
      row.appendChild(label);
      row.appendChild(detail);
      report.appendChild(row);
    }
  } catch (e) {
    report.innerHTML = `<div class="setup-report-row"><span class="setup-report-detail">Check failed: ${e?.message ?? e}</span></div>`;
  }
}

$('btn-setup-rerun').addEventListener('click', runSetupChecks);
$('btn-setup-open').addEventListener('click', () => {
  window.assistant.setupReopen().catch(() => {});
});

// --- Reset -------------------------------------------------------------------

/**
 * "Reset to default settings": restore config.json to the brand-new-install
 * defaults, re-seed the agent pool, and clear the task lists. User data
 * (chats, character cards, attachments, memory, skills, permissions) is
 * PRESERVED. A confirmation dialog states exactly what will happen.
 */
async function resetToDefaults() {
  const confirmed = confirm(
    'Reset to default settings?\n\n' +
      'This will:\n' +
      '  • Reset ALL settings (LLM, agent, context, chats, skills, MCP, MCP host, ' +
      'speech, UI, character) to brand-new-install defaults.\n' +
      '  • Re-seed the agent pool (agents + sampling presets) to the defaults.\n' +
      '  • Clear all task lists.\n\n' +
      'This will NOT delete:\n' +
      '  • Your chat history\n' +
      '  • Your character cards\n' +
      '  • Your attachments, memory, or skills\n\n' +
      'Continue?'
  );
  if (!confirmed) return;
  try {
    const ok = await window.assistant.configReset();
    if (ok) {
      flashStatus('reset', true, 'Reset to defaults ✓');
      // Reload the form so every field reflects the new defaults.
      const cfg = await window.assistant.configGet();
      loadLlm(cfg);
      loadAgent(cfg);
      loadContext(cfg);
      loadChats(cfg);
      loadSkills(cfg);
      loadMcp(cfg);
      loadMcpHost(cfg);
      loadSpeech(cfg);
      loadUi(cfg);
      await loadCharacter();
    } else {
      flashStatus('reset', false, 'Reset failed');
    }
  } catch (e) {
    flashStatus('reset', false, `Failed: ${e?.message ?? e}`);
  }
}

// Fix 4: re-populate the voice selector when the TTS provider changes.
$('speech-tts-provider').addEventListener('change', () => refreshTtsVoiceOptions());

$('btn-reset-defaults').addEventListener('click', resetToDefaults);

// --- Save buttons (delegated) ------------------------------------------------

for (const btn of document.querySelectorAll('.settings-save')) {
  const section = btn.dataset.section;
  btn.addEventListener('click', () => {
    switch (section) {
      case 'llm':
        // Re-fetch the model list after a successful LLM save so the datalist
        // reflects the newly persisted endpoint.
        return saveLlm().then((ok) => { if (ok) refreshLlmModels(); });
      case 'agent': return saveAgent();
      case 'context': return saveContext();
      case 'chats': return saveChats();
      case 'skills': return saveSkills();
      case 'mcp': return saveMcp();
      case 'mcphost': return saveMcpHost();
      case 'speech': return saveSpeech();
      case 'ui': return saveUi();
      case 'character': return saveCharacter();
    }
  });
}

// --- Initial load ------------------------------------------------------------

(async function init() {
  showSection('llm');
  await loadProviders();
  try {
    const cfg = await window.assistant.configGet();
    loadLlm(cfg);
    refreshLlmModels();
    loadAgent(cfg);
    loadContext(cfg);
    loadChats(cfg);
    loadSkills(cfg);
    loadMcp(cfg);
    loadMcpHost(cfg);
    loadSpeech(cfg);
    loadUi(cfg);
    await loadCharacter();
    await loadCommandRules();
  } catch (e) {
    console.error('[settings] failed to load config:', e);
  }
})();
// --- Command Rules (terminal approval rework) ---------------------------------

let commandRules = []; // working copy of command rules (always + never)

/** Load command rules from the main process. */
async function loadCommandRules() {
  try {
    commandRules = await window.assistant.commandRulesList();
    renderCommandRules();
  } catch (e) {
    console.warn('[settings] could not load command rules:', e);
  }
}

/** Render the ALWAYS + NEVER rule lists. */
function renderCommandRules() {
  const alwaysList = $('rules-always-list');
  const neverList = $('rules-never-list');
  if (!alwaysList || !neverList) return;

  alwaysList.innerHTML = '';
  neverList.innerHTML = '';

  const alwaysRules = commandRules.filter((r) => r.type === 'always');
  const neverRules = commandRules.filter((r) => r.type === 'never');

  for (const rule of alwaysRules) {
    alwaysList.appendChild(renderRuleItem(rule));
  }
  for (const rule of neverRules) {
    neverList.appendChild(renderRuleItem(rule));
  }
}

/** Render one rule item (tokens, reason, created date, delete button). */
function renderRuleItem(rule) {
  const item = document.createElement('div');
  item.className = 'rule-item' + (rule.isDefault ? ' default-rule' : '');

  const tokens = document.createElement('div');
  tokens.className = 'rule-tokens';
  tokens.textContent = rule.tokens.join(' ');
  item.appendChild(tokens);

  if (rule.reason) {
    const reason = document.createElement('div');
    reason.className = 'rule-reason';
    reason.textContent = `Reason: ${rule.reason}`;
    item.appendChild(reason);
  }

  const meta = document.createElement('div');
  meta.className = 'rule-meta';
  meta.textContent = `Created: ${new Date(rule.created).toLocaleString()}` +
    (rule.isDefault ? ' (default)' : '');
  item.appendChild(meta);

  const actions = document.createElement('div');
  actions.className = 'rule-actions';
  const del = document.createElement('button');
  del.className = 'rule-delete';
  del.textContent = 'Delete';
  del.addEventListener('click', async () => {
    if (!confirm(`Delete rule "${rule.tokens.join(' ')}"?`)) return;
    const ok = await window.assistant.commandRulesRemove(rule.type, rule.tokens);
    if (ok) {
      await loadCommandRules();
      flashStatus('rules', true, 'Rule deleted ✓');
    } else {
      flashStatus('rules', false, 'Failed to delete rule');
    }
  });
  actions.appendChild(del);
  item.appendChild(actions);

  return item;
}

/** Show the add-rule form for a given type. */
function showAddRuleForm(type) {
  const form = document.createElement('div');
  form.className = 'rule-edit-form';

  const tokensLabel = document.createElement('label');
  tokensLabel.textContent = 'Tokens (space-separated):';
  form.appendChild(tokensLabel);

  const tokensInput = document.createElement('input');
  tokensInput.type = 'text';
  tokensInput.placeholder = 'e.g. git commit';
  form.appendChild(tokensInput);

  let reasonInput = null;
  if (type === 'never') {
    const reasonLabel = document.createElement('label');
    reasonLabel.textContent = 'Reason (optional):';
    form.appendChild(reasonLabel);

    reasonInput = document.createElement('input');
    reasonInput.type = 'text';
    reasonInput.placeholder = 'e.g. dangerous operation';
    form.appendChild(reasonInput);
  }

  const actions = document.createElement('div');
  actions.className = 'rule-edit-actions';

  const saveBtn = document.createElement('button');
  saveBtn.className = 'rule-save';
  saveBtn.textContent = 'Add';
  saveBtn.addEventListener('click', async () => {
    const tokens = tokensInput.value.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) {
      flashStatus('rules', false, 'Tokens cannot be empty');
      return;
    }
    const reason = reasonInput ? reasonInput.value.trim() : undefined;
    const stored = await window.assistant.commandRulesAdd({ type, tokens, reason });
    if (stored) {
      form.remove();
      await loadCommandRules();
      flashStatus('rules', true, 'Rule added ✓');
    } else {
      flashStatus('rules', false, 'Failed to add rule');
    }
  });
  actions.appendChild(saveBtn);

  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'rule-cancel';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.addEventListener('click', () => form.remove());
  actions.appendChild(cancelBtn);

  form.appendChild(actions);

  // Insert the form at the top of the appropriate list.
  const list = type === 'always' ? $('rules-always-list') : $('rules-never-list');
  if (list) {
    list.insertBefore(form, list.firstChild);
    tokensInput.focus();
  }
}

$('btn-rule-add-always').addEventListener('click', () => showAddRuleForm('always'));
$('btn-rule-add-never').addEventListener('click', () => showAddRuleForm('never'));

// Listen for command-rules-changed events (refresh the lists).
window.assistant.onUIEvent((e) => {
  if (e.type === 'command-rules-changed') {
    loadCommandRules();
  }
});

