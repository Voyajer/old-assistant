// docking.js — a lightweight, dependency-free docking/layout manager for the
// renderer.
//
// Phase 3: the layout is now a RECURSIVE SPLIT TREE (VSCode/CAD-style
// tiling) instead of the old fixed 5-region model (top/left/center/right/
// bottom). Users can build arbitrary nested rows and columns by dragging panels
// onto drop zones and resizing the dividers between them.
//
// Layout model (per the plan):
//   A node is either a leaf (one or more panels as tabs) or a split (two
//   children + orientation):
//     { type: 'leaf',   panelId, panels: [panelId, ...], nodeId }
//     { type: 'split',  orientation: 'row' | 'column', size: number,
//                        children: [node, node], nodeId }
//   `size` is the pixel size of the FIRST child; the second child gets the
//   rest. 'row' = children side by side (left/right); 'column' = stacked
//   (top/bottom). A leaf's `panelId` is the ACTIVE tab; `panels` lists every
//   tab in that leaf (tab grouping is preserved from the old model).
//
// Capabilities (per panel):
//   • Dock anywhere in the split tree: drag a tab onto a panel body (tab-dock),
//     onto a divider (split that region), or onto a node's edge drop-zone
//     (subdivide THAT node — every leaf and split node has four edge zones).
//   • Float as a free, draggable + resizable box inside the window.
//   • Resize any split by dragging its divider.
//   • Tab grouping: multiple panels share a leaf as tabs.
//   • Item 15: drag a tab over a leaf's tab bar to insert it at an exact
//     position (a vertical accent line shows where it will land).
//   • Item 16: split any area into two tabbed areas (⬒ side-by-side /
//     ⬓ stacked buttons in the tab bar); an empty area shows "Drop a tab
//     here" and its ✕ merges the split back.
// • Hide/show (Window menu): hide removes the panel from the tree
//     WITHOUT destroying its container; show re-docks it to its last spot.
//   • Layout persistence to localStorage under `assistant-dock-layout-v2`,
//     with a one-time migration from the old `assistant-dock-layout-v1` layout.
//
// CRITICAL INVARIANT: each panel's content lives in ONE persistent
// `.panel-container` element that is created exactly once (in init()) and only
// ever re-parented — never destroyed or recreated. xterm terminal state and
// chat scroll state therefore survive any re-layout. Only the container's
// position in the tree changes.
//
// The manager is intentionally self-contained (vanilla JS, no bundler) to match
// the existing no-framework renderer setup. It is loaded BEFORE renderer.js.
//
// Public API (window.Panels):
//   Panels.register(def)  -> id
//       def = {
//         id: string,                 // required, unique
//         title: string,              // tab label
//         icon?: string,              // optional emoji/glyph
//         content: (containerEl) => (cleanupFn | void),
//         defaultLocation?: 'top'|'bottom'|'left'|'right'|'center',
//         defaultSize?: number,       // initial px size when docked
//         hiddenByDefault?: boolean,  // excluded from the default tree; starts hidden
//         onActivate?: (containerEl) => void,
//         onDeactivate?: (containerEl) => void,
//         onResize?: (containerEl) => void,
//       }
//   Panels.init()          -> build the layout (call once, after all registers)
//   Panels.resetLayout()   -> restore the default layout
//   Panels.activate(id)    -> show a panel's tab / bring a float to front
//   Panels.dock(id, loc)   -> dock a panel (loc: 'top'|'bottom'|'left'|'right'|'center')
//   Panels.float(id, x, y) -> float a panel at (x, y)
// Panels.hide(id) -> remove from the layout, keep the container
// Panels.show(id) -> re-dock to its last spot (or the main leaf)
//   Panels.isVisible(id)   -> true if the panel is currently in the layout
//   Panels.getPanel(id)    -> the panel record (advanced)
//   Panels.getRegions()    -> compatibility shim (see below)

(function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // Constants
  // ---------------------------------------------------------------------------
  const STORAGE_KEY_V2 = 'assistant-dock-layout-v2';
  const STORAGE_KEY_V1 = 'assistant-dock-layout-v1';
  const MIN_SPLIT = 80;        // px — smallest a split child may shrink to
  const MIN_FLOAT_W = 220;     // px — smallest a floating panel may be
  const MIN_FLOAT_H = 140;
  const DRAG_THRESHOLD = 5;    // px of movement before a press becomes a drag
  const LOCATIONS = ['top', 'bottom', 'left', 'right', 'center'];

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  const defs = new Map();          // id -> registration definition (pre-init)
  const panels = new Map();        // id -> panel record (post-init)
  let root = null;                 // the split-tree root node (or null)
  const nodeIndex = new Map();     // nodeId -> node (rebuilt after tree changes)
  let nodeCounter = 0;             // assigns stable nodeIds
  let zCounter = 10;
  let initialized = false;
  let drag = null;                 // active drag operation (see below)
  const activePanels = new Set();  // panel ids currently visible (for hooks)
  // Item 15: where a dragged tab would be inserted (exact position in a leaf's
  // tab list) + the persistent insertion-indicator element.
  let tabInsertion = null;         // { leafNode, index } or null
  let tabInsertIndicator = null;   // the .tab-insert-indicator element (or null)

  // DOM refs (resolved in init()).
  let dockRoot = null;
  let floatLayer = null;

  // A panel record:
  // {
  //   id, def, containerEl,        // containerEl is the persistent .panel-container
  //   location: 'docked'|'floating'|'hidden',
  //   floatRect: {x,y,w,h}|null,   // set when floating
  //   z: number,                   // z-index when floating
  //   lastLeafId: string|null,     // nodeId of the leaf it was last docked in
  // }

  // A drag operation:
  // { type: 'tab'|'divider'|'float-move'|'float-resize', ... }

  // ---------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------
  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  /**
   * render a visible error note into a panel container whose
   * content() builder threw (instead of leaving the panel blank).
   */
  function renderPanelError(containerEl, title, err) {
    const note = document.createElement('div');
    note.className = 'panel-error';
    const head = document.createElement('div');
    head.className = 'panel-error-title';
    head.textContent = '⚠ Panel failed to load: ' + title;
    const msg = document.createElement('div');
    msg.className = 'panel-error-msg';
    msg.textContent = (err && (err.message || String(err))) || 'Unknown error';
    note.appendChild(head);
    note.appendChild(msg);
    containerEl.appendChild(note);
  }

  // ---------------------------------------------------------------------------
  // Tree node constructors + traversal
  // ---------------------------------------------------------------------------
  function makeLeaf(panelIds, activePanelId) {
    const valid = (panelIds || []).filter((id) => panels.has(id));
    if (!valid.length) return null;
    const active = valid.includes(activePanelId) ? activePanelId : valid[0];
    return { type: 'leaf', panelId: active, panels: valid, nodeId: 'n' + ++nodeCounter };
  }

  /**
   * Item 16: an explicit EMPTY leaf — a tabbed area with no panels yet (the
   * "Drop a tab here" placeholder created by the split buttons). Unlike a
   * leaf that becomes empty when its last panel is hidden (which normalize
   * removes, merging the split back), an empty leaf carries the `empty` flag
   * and survives normalize until the user closes it or drops a tab into it.
   */
  function makeEmptyLeaf() {
    return { type: 'leaf', panelId: null, panels: [], empty: true, nodeId: 'n' + ++nodeCounter };
  }

  function splitNode(orientation, size, a, b) {
    return {
      type: 'split',
      orientation, // 'row' | 'column'
      size: Math.max(MIN_SPLIT, size || MIN_SPLIT),
      children: [a, b],
      nodeId: 'n' + ++nodeCounter,
    };
  }

  /** Walk every leaf in the tree, calling cb(leafNode). */
  function forEachLeaf(node, cb) {
    if (!node) return;
    if (node.type === 'leaf') {
      cb(node);
    } else {
      forEachLeaf(node.children[0], cb);
      forEachLeaf(node.children[1], cb);
    }
  }

  /** Find the leaf whose `panels` includes panelId. Returns {node,parent,index} or null. */
  function findLeafContaining(node, panelId) {
    if (!node) return null;
    if (node.type === 'leaf') {
      if (node.panels.includes(panelId)) return { node, parent: null, index: -1 };
      return null;
    }
    const ra = findLeafContaining(node.children[0], panelId);
    if (ra) { ra.parent = node; ra.index = 0; return ra; }
    const rb = findLeafContaining(node.children[1], panelId);
    if (rb) { rb.parent = node; rb.index = 1; return rb; }
    return null;
  }

  /**
   * Return the "main" leaf — the one that grows (always the LAST child of a
   * split, since the first child has a fixed pixel size). Used as the target
   * for 'center' docks, show() fallbacks, and newly-registered panels.
   */
  function findMainLeaf(node) {
    if (!node) return null;
    if (node.type === 'leaf') return node;
    return findMainLeaf(node.children[1]) || findMainLeaf(node.children[0]);
  }

  /**
   * Normalize the tree in place: drop empty leaves and collapse splits that
   * end up with a single child. Returns the (possibly new) root.
   */
  function normalize(node) {
    if (!node) return null;
    if (node.type === 'leaf') {
      if (!node.panels || !node.panels.length) {
        // Item 16: an explicit empty area (split placeholder) survives; a
        // leaf that lost its last panel is dropped (the split merges back).
        return node.empty ? node : null;
      }
      if (!node.panels.includes(node.panelId)) node.panelId = node.panels[0];
      return node;
    }
    const a = normalize(node.children[0]);
    const b = normalize(node.children[1]);
    if (!a) return b;
    if (!b) return a;
    node.children = [a, b];
    return node;
  }

  /** Rebuild the nodeId -> node index after a tree change. */
  function rebuildNodeIndex() {
    nodeIndex.clear();
    (function walk(n) {
      if (!n) return;
      nodeIndex.set(n.nodeId, n);
      if (n.type === 'split') {
        walk(n.children[0]);
        walk(n.children[1]);
      }
    })(root);
  }

  // ---------------------------------------------------------------------------
  // Registration
  // ---------------------------------------------------------------------------
  function register(def) {
    if (!def || !def.id) throw new Error('Panels.register: duplicate id "' + def.id + '"');
    if (defs.has(def.id)) throw new Error('Panels.register: duplicate id "' + def.id + '"');
    defs.set(def.id, def);
    return def.id;
  }

  // P1.5: late registration — add a panel AFTER init() (the dynamic chat tabs,
  // one per open chat). Creates the persistent container, runs content(), and
  // places the panel in the main leaf (or re-uses its saved spot). Returns the
  // panel id. No-op if the panel already exists.
  function add(def) {
    if (!def || !def.id) throw new Error('Panels.add: def.id is required');
    const id = def.id;
    if (panels.has(id)) return id;
    if (!initialized) {
      // Before init(): just register — init() builds the container and places
      // it in the main leaf during reconciliation.
      register(def);
      return id;
    }
    const containerEl = document.createElement('div');
    containerEl.className = 'panel-container';
    containerEl.dataset.panelId = id;
    if (typeof def.content === 'function') {
      try {
        def.content(containerEl);
      } catch (e) {
        console.error('[docking] content() failed for panel "' + id + '"', e);
        renderPanelError(containerEl, def.title || id, e);
      }
    }
    panels.set(id, {
      id, def, containerEl, location: 'hidden', floatRect: null, z: 0, lastLeafId: null,
    });
    const p = panels.get(id);
    let target = findMainLeaf(root);
    if (target) {
      placeInLeaf(target, id, true);
    } else {
      root = makeLeaf([id], id);
      p.lastLeafId = root.nodeId;
    }
    p.location = 'docked';
    root = normalize(root);
    rebuildNodeIndex();
    renderLayout();
    saveLayout();
    notifyVisibility();
    return id;
  }

  // ---------------------------------------------------------------------------
  // Init
  // ---------------------------------------------------------------------------
  function init() {
    if (initialized) return;
    initialized = true;

    dockRoot = document.getElementById('dock-root');
    floatLayer = document.getElementById('float-layer');
    if (!dockRoot || !floatLayer) {
      throw new Error('Panels.init: #dock-root and #float-layer must exist in the DOM');
    }

    // Create a persistent container for each registered panel and invoke its
    // content() builder exactly once. The container element survives layout
    // changes (docking/undocking/float/hide/show), so panel state (xterm
    // instances, chat messages, …) is preserved.
    for (const [id, def] of defs) {
      const containerEl = document.createElement('div');
      containerEl.className = 'panel-container';
      containerEl.dataset.panelId = id;
      if (typeof def.content === 'function') {
        try {
          def.content(containerEl);
        } catch (e) {
          console.error('[docking] content() failed for panel "' + id + '"', e);
          renderPanelError(containerEl, def.title || id, e);
        }
      }
      panels.set(id, {
        id,
        def,
        containerEl,
        location: 'docked',
        floatRect: null,
        z: 0,
        lastLeafId: null,
      });
    }

    // Restore a persisted v2 layout, migrate a v1 layout, or fall back to the
    // registered defaults.
    root = loadV2() || migrateV1(loadV1()) || buildDefaultTree();
    root = normalize(root);
    rebuildNodeIndex();

    // Reconcile panel locations with the tree:
    //  • a panel IN the tree is docked (a stale floating state from a
    //    discarded tree must not win — a container can only live in one place);
    //  • a panel NOT in the tree and not floating (e.g. a newly added panel
    //    such as the future Agents panel) is placed in the main leaf so it is
    //    visible instead of silently missing.
    for (const p of panels.values()) {
      if (p.location === 'hidden') continue;
      // A hiddenByDefault panel (e.g. Thinking in bubble mode) is excluded
      // from the default tree; keep it hidden instead of auto-placing it in
      // the main leaf. (A saved layout that still contains it is left as-is
      // here; the caller reconciles it with Panels.hide/show per the setting.)
      if (p.def.hiddenByDefault && !findLeafContaining(root, p.id)) {
        p.location = 'hidden';
        continue;
      }
      if (findLeafContaining(root, p.id)) {
        if (p.location === 'floating') {
          p.location = 'docked';
          p.floatRect = null;
          p.z = 0;
        }
        continue;
      }
      if (p.location === 'floating') continue;
      const main = findMainLeaf(root);
      if (main) {
        placeInLeaf(main, p.id, false);
      } else {
        root = makeLeaf([p.id], p.id);
        p.lastLeafId = root.nodeId;
      }
    }
    root = normalize(root);
    rebuildNodeIndex();

    renderLayout();
    syncActivation();
    wireEvents();
    saveLayout();
    notifyVisibility();
  }

  // ---------------------------------------------------------------------------
  // Default tree
  // ---------------------------------------------------------------------------
  // Builds a sensible split tree from each panel's defaultLocation:
  //   • top panels -> a top band (fixed height)
  //   • right panels -> a right column (fixed width)
  //   • left/center/bottom panels -> the main (growing) area, as tabs
  function buildDefaultTree() {
    const byLoc = { top: [], left: [], center: [], right: [], bottom: [] };
    for (const p of panels.values()) {
      if (p.def.hiddenByDefault) continue; // not part of the default layout
      const loc = p.def.defaultLocation || 'center';
      (byLoc[loc] || byLoc.center).push(p.id);
    }

    // Main area = left + center + bottom (as tabs in one leaf).
    const mainPanels = [...byLoc.left, ...byLoc.center, ...byLoc.bottom];
    const mainActive = byLoc.center[0] || byLoc.bottom[0] || byLoc.left[0] || null;
    let tree = makeLeaf(mainPanels, mainActive);

    // Right column (fixed width) to the left of the main area.
    if (byLoc.right.length) {
      const rightLeaf = makeLeaf(byLoc.right, byLoc.right[0]);
      const rightSize = panels.get(byLoc.right[0]).def.defaultSize || 320;
      tree = tree ? splitNode('row', rightSize, rightLeaf, tree) : rightLeaf;
    }
    // Top band (fixed height) above everything.
    if (byLoc.top.length) {
      const topLeaf = makeLeaf(byLoc.top, byLoc.top[0]);
      const topSize = panels.get(byLoc.top[0]).def.defaultSize || 300;
      tree = tree ? splitNode('column', topSize, topLeaf, tree) : topLeaf;
    }
    if (!tree) {
      const ids = [...panels.values()].filter((p) => !p.def.hiddenByDefault).map((p) => p.id);
      tree = makeLeaf(ids, ids[0] || null);
    }
    return tree;
  }

  // ---------------------------------------------------------------------------
  // Persistence (v2) + v1 migration
  // ---------------------------------------------------------------------------
  function saveLayout() {
    const state = {
      version: 2,
      tree: serializeTree(root),
      floating: [],
      hidden: [],
      zCounter,
    };
    for (const p of panels.values()) {
      if (p.location === 'floating') {
        state.floating.push({ id: p.id, rect: p.floatRect, z: p.z });
      } else if (p.location === 'hidden') {
        state.hidden.push({ id: p.id, lastLeafId: p.lastLeafId });
      }
    }
    try {
      localStorage.setItem(STORAGE_KEY_V2, JSON.stringify(state));
    } catch (e) {
      /* storage may be unavailable; ignore */
    }
  }

  function serializeTree(node) {
    if (!node) return null;
    if (node.type === 'leaf') {
      return { type: 'leaf', panelId: node.panelId, panels: node.panels, empty: !!node.empty };
    }
    return {
      type: 'split',
      orientation: node.orientation,
      size: node.size,
      children: [serializeTree(node.children[0]), serializeTree(node.children[1])],
    };
  }

  // Tolerant deserialization: a leaf whose panels are all unknown (e.g. a
  // panel removed in a newer version) is dropped, and a split with one missing
  // child collapses to the other — so a stale saved layout degrades gracefully
  // instead of being discarded wholesale.
  function deserializeTree(obj) {
    if (!obj || typeof obj !== 'object') return null;
    if (obj.type === 'leaf') {
      const ids = (obj.panels || (obj.panelId ? [obj.panelId] : [])).filter((id) => panels.has(id));
      if (!ids.length) {
        // Item 16: a saved empty area (split placeholder) is restored; a leaf
        // whose panels are all unknown is dropped.
        return obj.empty ? makeEmptyLeaf() : null;
      }
      return makeLeaf(ids, obj.panelId);
    }
    if (obj.type === 'split') {
      const a = deserializeTree(obj.children && obj.children[0]);
      const b = deserializeTree(obj.children && obj.children[1]);
      if (!a && !b) return null;
      if (!a) return b;
      if (!b) return a;
      return splitNode(obj.orientation, obj.size, a, b);
    }
    return null;
  }

  function loadV2() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_V2);
      if (!raw) return null;
      const state = JSON.parse(raw);
      if (!state || state.version !== 2) return null;
      // Apply floating/hidden state even when the tree is empty (all panels
      // were floating) so it isn't lost.
      applySavedExtras(state);
      const tree = deserializeTree(state.tree);
      if (!tree) return null;
      return tree;
    } catch (e) {
      return null;
    }
  }

  function loadV1() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_V1);
      if (!raw) return null;
      return JSON.parse(raw);
    } catch (e) {
      return null;
    }
  }

  // Apply floating/hidden/zCounter from a saved state object.
  function applySavedExtras(state) {
    for (const p of panels.values()) {
      p.location = 'docked';
      p.floatRect = null;
      p.z = 0;
      p.lastLeafId = null;
    }
    for (const f of state.floating || []) {
      const panel = panels.get(f.id);
      if (panel && f.rect) {
        panel.location = 'floating';
        panel.floatRect = f.rect;
        panel.z = f.z || 0;
      }
    }
    for (const h of state.hidden || []) {
      const panel = panels.get(h.id);
      if (panel) {
        panel.location = 'hidden';
        panel.lastLeafId = h.lastLeafId || null;
      }
    }
    zCounter = state.zCounter || 10;
  }

  /**
   * Migrate an old v1 (fixed 5-region) layout into a v2 split tree.
   *
   * The old model had: a top band, a middle row (left | center | right), and a
   * bottom band. The split-tree model stores the FIRST child's pixel size and
   * lets the second child take the rest, so a "growing middle + fixed bottom"
   * band can't be reproduced exactly. We therefore map the regions onto a clean
   * tree that preserves every panel and its tab grouping:
   *   • top   -> a top band (fixed height)
   *   • right -> a right column (fixed width)
   *   • left + center + bottom -> the main (growing) area, as tabs
   * If the result has no panels, the caller falls back to the default tree.
   */
  function migrateV1(v1) {
    if (!v1 || !v1.regions) return null;
    const r = v1.regions;
    const leaf = (region) =>
      region && region.panels && region.panels.length
        ? makeLeaf(region.panels, region.activePanel)
        : null;

    const topLeaf = leaf(r.top);
    const rightLeaf = leaf(r.right);
    const mainPanels = [];
    for (const reg of [r.left, r.center, r.bottom]) {
      if (reg && reg.panels) mainPanels.push(...reg.panels);
    }
    const mainActive =
      (r.center && r.center.activePanel) ||
      (r.bottom && r.bottom.activePanel) ||
      (r.left && r.left.activePanel) ||
      null;
    const mainLeaf = makeLeaf(mainPanels, mainActive);

    let tree = mainLeaf;
    if (rightLeaf) {
      tree = tree ? splitNode('row', (r.right && r.right.size) || 320, rightLeaf, tree) : rightLeaf;
    }
    if (topLeaf) {
      tree = tree ? splitNode('column', (r.top && r.top.size) || 300, topLeaf, tree) : topLeaf;
    }
    if (!tree) return null;

    // Carry over floating/hidden state from the v1 save.
    applySavedExtras({ floating: v1.floating, hidden: [], zCounter: v1.zCounter });
    return tree;
  }

  // ---------------------------------------------------------------------------
  // Layout rendering
  // ---------------------------------------------------------------------------
  // Rebuilds the dock tree DOM and the float layer. Panel containers are
  // persistent elements that get re-appended into their leaf bodies, so their
  // content (and any live xterm instances) is preserved across rebuilds.
  function renderLayout() {
    dockRoot.innerHTML = '';

    const content = document.createElement('div');
    content.className = 'split-content';
    if (root) content.appendChild(renderNode(root, 0));
    dockRoot.appendChild(content);

    // Rebuild the float layer.
    floatLayer.innerHTML = '';
    for (const panel of panels.values()) {
      if (panel.location === 'floating') {
        floatLayer.appendChild(buildFloatPanel(panel));
      }
    }

    syncActivation();
    // The tree may have changed sizes; re-fit every visible panel (xterm fit,
    // cytoscape fit, …). Panels that just became visible already got onActivate;
    // this covers panels that stayed visible but moved/resized. The onResize
    // handlers are rAF-throttled by the panels, so this is cheap.
    for (const id of currentVisibleSet()) callResize(id);
  }

  function renderNode(node, depth) {
    if (node.type === 'leaf') return renderLeaf(node, depth);

    const el = document.createElement('div');
    el.className = node.orientation === 'row' ? 'split-row' : 'split-col';
    el.dataset.nodeId = node.nodeId;

    const aEl = renderNode(node.children[0], depth + 1);
    const bEl = renderNode(node.children[1], depth + 1);
    // First child gets the stored pixel size; the second takes the rest.
    aEl.style.flex = '0 0 ' + node.size + 'px';
    bEl.style.flex = '1 1 0';
    aEl.style.minWidth = '0';
    aEl.style.minHeight = '0';
    bEl.style.minWidth = '0';
    bEl.style.minHeight = '0';

    el.appendChild(aEl);
    el.appendChild(buildDivider(node));
    el.appendChild(bEl);
    for (const zone of buildDropZones(node, depth)) el.appendChild(zone);
    return el;
  }

  // The four edge drop-zones for a node (visible only while a drag is in
  // progress). Each zone's z-index is 40 + depth, so a deeper (inner) node's
  // zones paint above a shallower node's zones and the innermost zone under
  // the cursor wins the elementFromPoint hit-test. (The node wrappers must
  // NOT create stacking contexts — see .split-row/.split-col/.split-leaf in
  // styles.css — or the root's zones would always paint on top.)
  function buildDropZones(node, depth) {
    const zones = [];
    for (const edge of ['top', 'right', 'bottom', 'left']) {
      const zone = document.createElement('div');
      zone.className = 'drop-zone';
      zone.dataset.edge = edge;
      zone.dataset.nodeId = node.nodeId;
      zone.style.zIndex = String(40 + depth);
      zones.push(zone);
    }
    return zones;
  }

  function renderLeaf(node, depth) {
    const el = document.createElement('div');
    el.className = 'split-leaf';
    el.dataset.nodeId = node.nodeId;

    // Tab bar (one tab per panel in this leaf).
    const tabbar = document.createElement('div');
    tabbar.className = 'leaf-tabbar';
    tabbar.dataset.nodeId = node.nodeId;
    for (const panelId of node.panels) {
      const panel = panels.get(panelId);
      const tab = document.createElement('div');
      tab.className = 'leaf-tab' + (panelId === node.panelId ? ' active' : '');
      tab.dataset.panelId = panelId;
      tab.title = 'Drag to move, click to show';
      const icon = document.createElement('span');
      icon.className = 'leaf-tab-icon';
      icon.textContent = panel.def.icon || '';
      tab.appendChild(icon);
      const label = document.createElement('span');
      label.className = 'leaf-tab-label';
      label.textContent = panel.def.title;
      tab.appendChild(label);
      // P1.5: per-tab hover-✕ for `closable` panels (the chat tabs). Clicking
      // calls the panel's onClose hook — D1: closing a chat tab hides the view
      // but the runtime keeps running in the background.
      if (panel.def.closable) {
        const x = document.createElement('button');
        x.className = 'leaf-tab-close';
        x.title = 'Close tab (the chat keeps running in the background)';
        x.textContent = '✕';
        x.addEventListener('click', (ev) => {
          ev.stopPropagation();
          closePanel(panelId);
        });
        tab.appendChild(x);
      }
      tabbar.appendChild(tab);
    }
    const spacer = document.createElement('span');
    spacer.className = 'leaf-tabbar-spacer';
    tabbar.appendChild(spacer);
    // Item 8 (splitting.png): the ⬒/⬓ split buttons are GONE. Splitting is
    // done via the highlighted borders — drag a panel's TAB onto a node's edge
    // drop-zone (or an existing divider) and the region splits there. The
    // splitArea() helper stays for programmatic use / saved layouts.
    const floatBtn = document.createElement('button');
    floatBtn.className = 'leaf-float-btn';
    floatBtn.title = 'Float this panel';
    floatBtn.textContent = '⧉';
    floatBtn.addEventListener('click', () => {
      const id = node.panelId || node.panels[0];
      if (id) {
        const rect = el.getBoundingClientRect();
        floatPanel(id, rect.left + 40, rect.top + 40);
      }
    });
    tabbar.appendChild(floatBtn);
    const closeBtn = document.createElement('button');
    closeBtn.className = 'leaf-close-btn';
    // Item 16: for an empty area the ✕ closes the area (merging the split
    // back); otherwise it hides the active panel.
    closeBtn.title = node.empty ? 'Close this area (merge back)' : 'Hide this panel';
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', () => {
      if (node.empty) {
        closeEmptyArea(node);
        return;
      }
      const id = node.panelId || node.panels[0];
      if (id) hidePanel(id);
    });
    tabbar.appendChild(closeBtn);
    el.appendChild(tabbar);

    // Body: all panel containers overlap; only the active one is visible.
    const body = document.createElement('div');
    body.className = 'leaf-body';
    if (node.empty) {
      // Item 16: the empty-area placeholder (a drop target for tabs).
      const ph = document.createElement('div');
      ph.className = 'leaf-empty-placeholder';
      ph.textContent = 'Drop a tab here';
      body.appendChild(ph);
    } else {
      for (const panelId of node.panels) {
        const panel = panels.get(panelId);
        panel.containerEl.classList.toggle('active', panelId === node.panelId);
        panel.lastLeafId = node.nodeId;
        body.appendChild(panel.containerEl);
      }
    }
    el.appendChild(body);

    for (const zone of buildDropZones(node, depth)) el.appendChild(zone);

    return el;
  }

  /**
   * Item 16: split a node's area into two tabbed areas. The node keeps its
   * CURRENT on-screen size (measured from its rendered element — a leaf has no
   * stored `size`; that belongs to its parent split); the new EMPTY area (a
   * "Drop a tab here" placeholder) takes the rest. 'row' = side by side
   * (vertical divider); 'column' = stacked (horizontal divider).
   */
  function splitArea(node, orientation) {
    if (!node || node.type !== 'leaf' || node.empty) return;
    const empty = makeEmptyLeaf();
    const rect = nodeRect(node);
    // A ~50/50 split: the existing node (first child) gets half the region's
    // size; the new empty area (second child) takes the rest. (Using the full
    // dimension would leave the new area at 0px.)
    const size = Math.round((orientation === 'row' ? rect.width : rect.height) / 2);
    const wrapper = splitNode(orientation, size, node, empty);
    const loc = findNodeLocation(root, node.nodeId);
    if (loc) {
      loc.parent.children[loc.index] = wrapper;
    } else {
      root = wrapper;
    }
    root = normalize(root);
    rebuildNodeIndex();
    renderLayout();
    saveLayout();
    notifyVisibility();
  }

  /**
   * Item 16: close an empty area — remove the split that holds it and promote
   * the OTHER child to the split's position (the split's stored size is
   * discarded; the promoted child takes the split's whole region). normalize
   * then collapses any now-redundant nested splits.
   */
  function closeEmptyArea(node) {
    if (!node || node.type !== 'leaf' || !node.empty) return;
    const loc = findNodeLocation(root, node.nodeId);
    if (!loc) return; // an empty leaf can never be the root (normalize)
    const split = loc.parent; // the split that contains the empty leaf
    const sibling = split.children[loc.index === 0 ? 1 : 0];
    // Replace the split with the sibling in the split's own parent (or root).
    const splitLoc = findNodeLocation(root, split.nodeId);
    if (splitLoc) {
      splitLoc.parent.children[splitLoc.index] = sibling;
    } else {
      root = sibling;
    }
    root = normalize(root);
    rebuildNodeIndex();
    renderLayout();
    saveLayout();
    notifyVisibility();
  }

  function buildDivider(node) {
    const el = document.createElement('div');
    el.className = 'split-divider' + (node.orientation === 'row' ? ' split-divider-row' : ' split-divider-col');
    el.dataset.nodeId = node.nodeId;
    el.title = 'Drag to resize';
    return el;
  }

  function buildFloatPanel(panel) {
    const el = document.createElement('div');
    el.className = 'float-panel';
    el.dataset.panelId = panel.id;
    const r = panel.floatRect;
    el.style.left = r.x + 'px';
    el.style.top = r.y + 'px';
    el.style.width = r.w + 'px';
    el.style.height = r.h + 'px';
    el.style.zIndex = String(panel.z);

    const titlebar = document.createElement('div');
    titlebar.className = 'float-titlebar';
    const icon = document.createElement('span');
    icon.className = 'float-titlebar-icon';
    icon.textContent = panel.def.icon || '';
    titlebar.appendChild(icon);
    const label = document.createElement('span');
    label.className = 'float-titlebar-label';
    label.textContent = panel.def.title;
    titlebar.appendChild(label);
    const spacer = document.createElement('span');
    spacer.className = 'float-titlebar-spacer';
    titlebar.appendChild(spacer);
    const dockBtn = document.createElement('button');
    dockBtn.className = 'float-dock-btn';
    dockBtn.title = 'Dock to the main area';
    dockBtn.textContent = '⊡';
    dockBtn.addEventListener('click', () => dockPanel(panel.id, 'center'));
    titlebar.appendChild(dockBtn);
    el.appendChild(titlebar);

    const body = document.createElement('div');
    body.className = 'float-body';
    body.appendChild(panel.containerEl);
    el.appendChild(body);

    for (const dir of ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']) {
      const handle = document.createElement('div');
      handle.className = 'float-resize-handle ' + dir;
      el.appendChild(handle);
    }
    return el;
  }

  // ---------------------------------------------------------------------------
  // Activation / deactivation / resize hooks
  // ---------------------------------------------------------------------------
  // A panel is "visible" (and thus active) when it is the active tab of its
  // leaf, or when it is floating. syncActivation() diffs the visible set and
  // fires onActivate/onDeactivate accordingly.
  function currentVisibleSet() {
    const s = new Set();
    forEachLeaf(root, (leaf) => {
      if (leaf.panelId) s.add(leaf.panelId);
    });
    for (const p of panels.values()) {
      if (p.location === 'floating') s.add(p.id);
    }
    return s;
  }

  function syncActivation() {
    const nowVisible = currentVisibleSet();
    for (const id of nowVisible) {
      if (!activePanels.has(id)) {
        activePanels.add(id);
        callActivate(id);
      }
    }
    for (const id of activePanels) {
      if (!nowVisible.has(id)) {
        activePanels.delete(id);
        callDeactivate(id);
      }
    }
  }

  function callActivate(panelId) {
    const panel = panels.get(panelId);
    if (panel && typeof panel.def.onActivate === 'function') {
      try {
        panel.def.onActivate(panel.containerEl);
      } catch (e) {
        console.error('[docking] onActivate failed for "' + panelId + '"', e);
      }
    }
  }

  function callDeactivate(panelId) {
    const panel = panels.get(panelId);
    if (panel && typeof panel.def.onDeactivate === 'function') {
      try {
        panel.def.onDeactivate(panel.containerEl);
      } catch (e) {
        console.error('[docking] onDeactivate failed for "' + panelId + '"', e);
      }
    }
  }

  function callResize(panelId) {
    const panel = panels.get(panelId);
    if (panel && typeof panel.def.onResize === 'function') {
      try {
        panel.def.onResize(panel.containerEl);
      } catch (e) {
        console.error('[docking] onResize failed for "' + panelId + '"', e);
      }
    }
  }

  // Notify the visible panels in a subtree of a resize (after a divider drag).
  function notifyResizeInSubtree(node) {
    const visible = currentVisibleSet();
    forEachLeaf(node, (leaf) => {
      if (leaf.panelId && visible.has(leaf.panelId)) callResize(leaf.panelId);
    });
  }

  // ---------------------------------------------------------------------------
  // Panel operations
  // ---------------------------------------------------------------------------
  function removeFromCurrentLocation(panel) {
    if (panel.location === 'docked') {
      const found = findLeafContaining(root, panel.id);
      if (found) {
        const leaf = found.node;
        leaf.panels = leaf.panels.filter((id) => id !== panel.id);
        if (leaf.panelId === panel.id) leaf.panelId = leaf.panels[0] || null;
      }
    }
    panel.floatRect = null;
  }

  function placeInLeaf(leaf, panelId, activate) {
    const panel = panels.get(panelId);
    if (!panel || !leaf) return;
    if (!leaf.panels.includes(panelId)) leaf.panels.push(panelId);
    // Item 16: a panel landed in an empty area — it is no longer empty.
    if (leaf.empty) leaf.empty = false;
    if (activate) leaf.panelId = panelId;
    panel.location = 'docked';
    panel.floatRect = null;
    panel.lastLeafId = leaf.nodeId;
  }

  function dockPanel(panelId, location) {
    const panel = panels.get(panelId);
    if (!panel) return;
    if (!LOCATIONS.includes(location)) location = 'center';
    removeFromCurrentLocation(panel);

    const size = panel.def.defaultSize || 320;
    const leaf = makeLeaf([panelId], panelId);

    if (!root) {
      // No docked content (everything floating) — the panel becomes the root.
      root = leaf;
    } else if (location === 'top') {
      root = splitNode('column', size, leaf, root);
    } else if (location === 'left') {
      root = splitNode('row', size, leaf, root);
    } else if (location === 'right') {
      // New panel on the right (second child takes the rest). The model stores
      // the FIRST child's size, so give the existing content the remainder and
      // let the new panel get its defaultSize.
      const rootRect = dockRoot.getBoundingClientRect();
      const firstSize = clamp(rootRect.width - size, MIN_SPLIT, Math.max(MIN_SPLIT, rootRect.width - MIN_SPLIT));
      root = splitNode('row', firstSize, root, leaf);
    } else if (location === 'bottom') {
      const rootRect = dockRoot.getBoundingClientRect();
      const firstSize = clamp(rootRect.height - size, MIN_SPLIT, Math.max(MIN_SPLIT, rootRect.height - MIN_SPLIT));
      root = splitNode('column', firstSize, root, leaf);
    } else {
      // 'center': tab-dock into the main leaf, or become the root.
      const main = findMainLeaf(root);
      if (main) {
        placeInLeaf(main, panelId, true);
      } else {
        root = leaf;
      }
    }

    root = normalize(root);
    rebuildNodeIndex();
    renderLayout();
    saveLayout();
    notifyVisibility();
  }

  function floatPanel(panelId, x, y) {
    const panel = panels.get(panelId);
    if (!panel) return;
    removeFromCurrentLocation(panel);
    panel.location = 'floating';
    panel.z = ++zCounter;
    const w = panel.def.defaultSize || 480;
    const h = 340;
    panel.floatRect = {
      x: clamp(x, 0, Math.max(0, window.innerWidth - w)),
      y: clamp(y, 0, Math.max(0, window.innerHeight - h)),
      w,
      h,
    };
    root = normalize(root);
    rebuildNodeIndex();
    renderLayout();
    saveLayout();
    notifyVisibility();
  }

  function activatePanel(panelId) {
    const panel = panels.get(panelId);
    if (!panel) return;

    if (panel.location === 'docked') {
      const found = findLeafContaining(root, panelId);
      if (!found) return;
      const leaf = found.node;
      if (leaf.panelId === panelId) return;
      const oldActive = leaf.panelId;
      leaf.panelId = panelId;
      // Update the tab bar + body visibility in place (no full re-render).
      const leafEl = dockRoot.querySelector('.split-leaf[data-node-id="' + leaf.nodeId + '"]');
      if (leafEl) {
        leafEl.querySelectorAll('.leaf-tab').forEach((tab) => {
          tab.classList.toggle('active', tab.dataset.panelId === panelId);
        });
        leafEl.querySelectorAll('.panel-container').forEach((c) => {
          c.classList.toggle('active', c.dataset.panelId === panelId);
        });
      }
      // Keep the visible-set in sync so a later syncActivation() doesn't
      // double-fire the hooks.
      if (oldActive) {
        activePanels.delete(oldActive);
        callDeactivate(oldActive);
      }
      activePanels.add(panelId);
      callActivate(panelId);
      saveLayout();
    } else if (panel.location === 'floating') {
      panel.z = ++zCounter;
      const el = floatLayer.querySelector('.float-panel[data-panel-id="' + panelId + '"]');
      if (el) el.style.zIndex = String(panel.z);
      callActivate(panelId);
      saveLayout();
    }
  }

  // --- hide / show / isVisible -------------------------------------
  function hidePanel(panelId) {
    const panel = panels.get(panelId);
    if (!panel || panel.location === 'hidden') return;
    // Guard: never allow the LAST visible panel to be hidden — that would leave
    // an empty, unusable layout (in practice this keeps the chat visible).
    const visibleCount = [...panels.values()].filter((p) => p.location !== 'hidden').length;
    if (visibleCount <= 1) return;
    // Remember where it was so show() can restore it.
    if (panel.location === 'docked') {
      const found = findLeafContaining(root, panelId);
      if (found) panel.lastLeafId = found.node.nodeId;
    }
    removeFromCurrentLocation(panel);
    panel.location = 'hidden';
    root = normalize(root);
    rebuildNodeIndex();
    renderLayout();
    saveLayout();
    notifyVisibility();
  }

  function showPanel(panelId) {
    const panel = panels.get(panelId);
    if (!panel || panel.location !== 'hidden') return;

    // Restore to its last leaf if it still exists, else the main leaf, else
    // create a new root leaf.
    let target = panel.lastLeafId ? nodeIndex.get(panel.lastLeafId) : null;
    if (!target || target.type !== 'leaf' || !target.panels.length) target = null;
    if (!target) target = findMainLeaf(root);

    if (target) {
      placeInLeaf(target, panelId, true);
    } else {
      root = makeLeaf([panelId], panelId);
      panel.lastLeafId = root.nodeId;
    }
    panel.location = 'docked';
    root = normalize(root);
    rebuildNodeIndex();
    renderLayout();
    saveLayout();
    notifyVisibility();
  }

  function isVisible(panelId) {
    const panel = panels.get(panelId);
    return !!panel && panel.location !== 'hidden';
  }

  // P1.5: close a `closable` panel's tab (the per-tab hover-✕). Calls the
  // panel's onClose hook FIRST (so the owner can clean up / report to main),
  // then hides the panel from the layout (its container survives, so re-
  // showing it restores the same DOM — chat scroll position included).
  function closePanel(panelId) {
    const panel = panels.get(panelId);
    if (!panel || !panel.def.closable) return;
    if (typeof panel.def.onClose === 'function') {
     try {
       panel.def.onClose();
     } catch (e) {
       console.error('[docking] onClose failed for panel "' + panelId + '"', e);
     }
    }
    hidePanel(panelId);
  }

  // P1.5 (issue 5): fully remove a panel — unlike close() (which hides it and
  // keeps its container so re-showing restores the same DOM), this drops the
  // record from the layout entirely. A later add() with the same id then
  // rebuilds it fresh instead of no-op'ing on the stale hidden record. Used by
  // chat tabs: a closed chat tab is gone until reopened from Previous Chats.
  function removePanel(panelId) {
    const panel = panels.get(panelId);
    if (!panel) return;
    removeFromCurrentLocation(panel);
    if (panel.containerEl && panel.containerEl.parentNode) {
      panel.containerEl.remove();
    }
    panels.delete(panelId);
    activePanels.delete(panelId);
    root = normalize(root);
    rebuildNodeIndex();
    renderLayout();
    saveLayout();
    notifyVisibility();
  }

  // P1.5: update a panel's tab label live (agent-generated chat titles).
  // Updates the docked leaf-tab label and, when floating, the float titlebar.
  function setTitle(panelId, title) {
    const panel = panels.get(panelId);
    if (!panel) return;
    panel.def.title = title;
    for (const el of document.querySelectorAll(
      '.leaf-tab[data-panel-id="' + CSS.escape(panelId) + '"] .leaf-tab-label'
    )) {
      el.textContent = title;
    }
    const floatLabel = document.querySelector(
      '.float-panel[data-panel-id="' + CSS.escape(panelId) + '"] .float-titlebar-label'
    );
    if (floatLabel) floatLabel.textContent = title;
  }

  // Report the current visibility map to the main process so the Window menu
  // can keep its checkmarks in sync.
  function getVisibilityMap() {
    const map = {};
    for (const [id, p] of panels) map[id] = p.location !== 'hidden';
    return map;
  }

  function notifyVisibility() {
    try {
      if (window.assistant && typeof window.assistant.reportPanelVisibility === 'function') {
        window.assistant.reportPanelVisibility(getVisibilityMap());
      }
    } catch (e) {
      /* bridge not ready; ignore */
    }
  }

  // ---------------------------------------------------------------------------
  // Reset
  // ---------------------------------------------------------------------------
  function resetLayout() {
    try {
      localStorage.removeItem(STORAGE_KEY_V2);
      localStorage.removeItem(STORAGE_KEY_V1);
    } catch (e) {
      /* ignore */
    }
    for (const p of panels.values()) {
      // hiddenByDefault panels (e.g. Thinking) start hidden, matching the
      // default tree that excludes them.
      p.location = p.def.hiddenByDefault ? 'hidden' : 'docked';
      p.floatRect = null;
      p.z = 0;
      p.lastLeafId = null;
    }
    root = buildDefaultTree();
    root = normalize(root);
    rebuildNodeIndex();
    renderLayout();
    saveLayout();
    notifyVisibility();
  }

  // ---------------------------------------------------------------------------
  // Drag handling (mouse events)
  // ---------------------------------------------------------------------------
  function onDockMouseDown(e) {
    if (e.button !== 0) return;
    // Tab press -> potential drag-to-move (or click-to-activate).
    const tab = e.target.closest('.leaf-tab');
    if (tab) {
      drag = {
        type: 'tab',
        panelId: tab.dataset.panelId,
        startX: e.clientX,
        startY: e.clientY,
        started: false,
        ghost: null,
      };
      e.preventDefault();
      return;
    }
    // Divider press -> resize.
    const divider = e.target.closest('.split-divider');
    if (divider) {
      drag = {
        type: 'divider',
        nodeId: divider.dataset.nodeId,
        startX: e.clientX,
        startY: e.clientY,
        started: false,
      };
      e.preventDefault();
    }
  }

  function onFloatMouseDown(e) {
    if (e.button !== 0) return;
    const floatEl = e.target.closest('.float-panel');
    if (!floatEl) return;
    const panelId = floatEl.dataset.panelId;
    const panel = panels.get(panelId);
    if (!panel) return;

    const handle = e.target.closest('.float-resize-handle');
    if (handle) {
      const dir = handle.classList[1];
      drag = {
        type: 'float-resize',
        panelId,
        dir,
        startX: e.clientX,
        startY: e.clientY,
        started: false,
        origRect: { ...panel.floatRect },
      };
      e.preventDefault();
      return;
    }
    if (e.target.closest('.float-titlebar')) {
      const r = panel.floatRect;
      drag = {
        type: 'float-move',
        panelId,
        startX: e.clientX,
        startY: e.clientY,
        started: false,
        offsetX: e.clientX - r.x,
        offsetY: e.clientY - r.y,
      };
      e.preventDefault();
    }
  }

  function onMouseMove(e) {
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;

    if (!drag.started) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      drag.started = true;
      if (drag.type === 'tab') {
        drag.ghost = createGhost(drag.panelId);
        document.body.appendChild(drag.ghost);
        document.body.classList.add('panel-dragging');
      } else if (drag.type === 'float-move') {
        document.body.classList.add('panel-dragging');
        const el = floatLayer.querySelector('.float-panel[data-panel-id="' + drag.panelId + '"]');
        if (el) el.style.pointerEvents = 'none';
      }
    }

    switch (drag.type) {
      case 'tab':
        moveGhost(drag.ghost, e.clientX, e.clientY);
        highlightDropTarget(e.clientX, e.clientY);
        break;
      case 'float-move': {
        const panel = panels.get(drag.panelId);
        if (panel) {
          moveFloat(drag.panelId, e.clientX - drag.offsetX, e.clientY - drag.offsetY);
          highlightDropTarget(e.clientX, e.clientY);
        }
        break;
      }
      case 'float-resize':
        resizeFloat(drag.panelId, e.clientX, e.clientY);
        break;
      case 'divider':
        resizeDivider(drag.nodeId, e.clientX, e.clientY);
        break;
    }
  }

  function onMouseUp(e) {
    if (!drag) return;
    const d = drag;
    drag = null;
    clearDropHighlight();
    document.body.classList.remove('panel-dragging');

    if (d.type === 'tab') {
      if (d.ghost) d.ghost.remove();
      if (!d.started) {
        activatePanel(d.panelId);
        return;
      }
      // Item 15: a drop on a leaf's TAB BAR inserts at the exact position
      // (recomputed from the release point); a drop on the leaf body appends.
      const target = hitTest(e.clientX, e.clientY);
      if (target && target.type === 'tabbar') {
        tabDock(d.panelId, target.node, tabInsertIndex(target.node, e.clientX));
      } else if (target && target.type === 'leaf') {
        tabDock(d.panelId, target.node);
      } else if (target && target.type === 'divider') {
        splitAtDivider(d.panelId, target.node);
      } else if (target && target.type === 'zone') {
        splitAtNodeEdge(d.panelId, target.node, target.edge);
      } else {
        floatPanel(d.panelId, e.clientX - 120, e.clientY - 20);
      }
    } else if (d.type === 'float-move') {
      if (!d.started) return;
      const el = floatLayer.querySelector('.float-panel[data-panel-id="' + d.panelId + '"]');
      if (el) el.style.pointerEvents = '';
      const target = hitTest(e.clientX, e.clientY);
      if (target && target.type === 'tabbar') {
        tabDock(d.panelId, target.node, tabInsertIndex(target.node, e.clientX));
      } else if (target && target.type === 'leaf') {
        tabDock(d.panelId, target.node);
      } else if (target && target.type === 'divider') {
        splitAtDivider(d.panelId, target.node);
      } else if (target && target.type === 'zone') {
        splitAtNodeEdge(d.panelId, target.node, target.edge);
      }
      // Otherwise it stays floating at its new position.
    }
    // float-resize and divider: nothing extra to do on release.
  }

  // --- Ghost (visual feedback while dragging a tab out) ---
  function createGhost(panelId) {
    const panel = panels.get(panelId);
    const ghost = document.createElement('div');
    ghost.className = 'drag-ghost';
    ghost.textContent = (panel.def.icon ? panel.def.icon + ' ' : '') + panel.def.title;
    return ghost;
  }

  function moveGhost(ghost, x, y) {
    if (!ghost) return;
    ghost.style.left = x + 'px';
    ghost.style.top = y + 'px';
  }

  // --- Drop operations ---
  // Tab-dock: add the panel as a tab in the target leaf and make it active.
  // Item 15: when `insertionIndex` is given, the tab is inserted at that exact
  // position in the leaf's tab list instead of appended to the end.
  function tabDock(panelId, targetLeaf, insertionIndex) {
    const panel = panels.get(panelId);
    if (!panel || !targetLeaf) return;
    removeFromCurrentLocation(panel);
    if (typeof insertionIndex === 'number') {
      const idx = Math.max(0, Math.min(insertionIndex, targetLeaf.panels.length));
      targetLeaf.panels.splice(idx, 0, panelId);
      // Item 16: a panel landed in an empty area — it is no longer empty.
      if (targetLeaf.empty) targetLeaf.empty = false;
      targetLeaf.panelId = panelId;
      panel.location = 'docked';
      panel.floatRect = null;
      panel.lastLeafId = targetLeaf.nodeId;
    } else {
      placeInLeaf(targetLeaf, panelId, true);
    }
    tabInsertion = null;
    root = normalize(root);
    rebuildNodeIndex();
    renderLayout();
    saveLayout();
    notifyVisibility();
  }

  // Split at a divider: replace the divider's split's FIRST child with a new
  // split that holds the dragged panel + that child. The new split uses the
  // parent's orientation (so a row divider stacks left/right, a column divider
  // stacks top/bottom).
  function splitAtDivider(panelId, splitNodeRef) {
    const panel = panels.get(panelId);
    if (!panel || !splitNodeRef || splitNodeRef.type !== 'split') return;
    removeFromCurrentLocation(panel);
    const newLeaf = makeLeaf([panelId], panelId);
    const size = panel.def.defaultSize || 240;
    const first = splitNodeRef.children[0];
    const inner = splitNode(splitNodeRef.orientation, size, newLeaf, first);
    splitNodeRef.children[0] = inner;
    root = normalize(root);
    rebuildNodeIndex();
    renderLayout();
    saveLayout();
    notifyVisibility();
  }

  // Split at a per-node edge drop-zone: wrap the target node in a new split so
  // the dragged panel becomes a new sibling of THAT node (subdividing the
  // node's region). The new split fills exactly the node's current area, so
  // the node shrinks to make room: the new panel gets its defaultSize and the
  // node takes the rest (the model stores the FIRST child's pixel size).
  //   right  -> row:    [node, newLeaf]   (node keeps its width minus the new panel)
  //   left   -> row:    [newLeaf, node]
  //   bottom -> column: [node, newLeaf]
  //   top    -> column: [newLeaf, node]
  function splitAtNodeEdge(panelId, targetNode, edge) {
    const panel = panels.get(panelId);
    if (!panel || !targetNode) return;
    removeFromCurrentLocation(panel);
    const newLeaf = makeLeaf([panelId], panelId);
    const size = panel.def.defaultSize || 280;

    let wrapper;
    if (edge === 'right' || edge === 'left') {
      const rect = nodeRect(targetNode);
      const nodeSize = clamp(rect.width - size, MIN_SPLIT, Math.max(MIN_SPLIT, rect.width - MIN_SPLIT));
      wrapper = edge === 'right'
        ? splitNode('row', nodeSize, targetNode, newLeaf)
        : splitNode('row', size, newLeaf, targetNode);
    } else {
      const rect = nodeRect(targetNode);
      const nodeSize = clamp(rect.height - size, MIN_SPLIT, Math.max(MIN_SPLIT, rect.height - MIN_SPLIT));
      wrapper = edge === 'bottom'
        ? splitNode('column', nodeSize, targetNode, newLeaf)
        : splitNode('column', size, newLeaf, targetNode);
    }

    // Replace the node in its parent (or at the root).
    const loc = findNodeLocation(root, targetNode.nodeId);
    if (loc) {
      loc.parent.children[loc.index] = wrapper;
    } else {
      root = wrapper;
    }
    root = normalize(root);
    rebuildNodeIndex();
    renderLayout();
    saveLayout();
    notifyVisibility();
  }

  // Current on-screen rect of a tree node (its rendered wrapper element).
  // Targets the wrapper classes explicitly: dividers and drop-zones also carry
  // the node's data-node-id, so a bare [data-node-id] match would be ambiguous.
  function nodeRect(node) {
    const el = dockRoot.querySelector(
      '.split-leaf[data-node-id="' + node.nodeId + '"], ' +
      '.split-row[data-node-id="' + node.nodeId + '"], ' +
      '.split-col[data-node-id="' + node.nodeId + '"]'
    );
    if (el) return el.getBoundingClientRect();
    return dockRoot.getBoundingClientRect();
  }

  // Locate a node by nodeId: returns {parent, index} or null if it is the root.
  function findNodeLocation(node, nodeId) {
    if (!node) return null;
    if (node.nodeId === nodeId) return null; // the root
    if (node.type === 'split') {
      if (node.children[0].nodeId === nodeId) return { parent: node, index: 0 };
      if (node.children[1].nodeId === nodeId) return { parent: node, index: 1 };
      const ra = findNodeLocation(node.children[0], nodeId);
      if (ra) return ra;
      return findNodeLocation(node.children[1], nodeId);
    }
    return null;
  }

  // --- Drop-target hit testing + highlight ---
  // Resolution order: (Item 15) a leaf's TAB BAR — checked geometrically
  // FIRST, because the top/bottom edge drop-zones (14px) paint over the tab
  // bar and elementFromPoint would return the zone instead of the tab bar;
  // then per-node edge drop-zone (innermost wins — zones are painted above
  // their ancestors, so elementFromPoint returns the topmost one), then
  // divider, then leaf center (tab-dock).
  function hitTest(x, y) {
    // Item 15: cursor over a leaf's tab bar = precise tab-insertion target.
    // (Geometric check — the edge zones overlap the tab bar's top 14px.)
    for (const tabbar of dockRoot.querySelectorAll('.leaf-tabbar')) {
      const r = tabbar.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
        const leafEl = tabbar.closest('.split-leaf');
        if (leafEl) {
          const node = nodeIndex.get(leafEl.dataset.nodeId);
          if (node && node.type === 'leaf') return { type: 'tabbar', node, x };
        }
      }
    }
    const el = document.elementFromPoint(x, y);
    if (!el) return null;
    const zone = el.closest('.drop-zone');
    if (zone) {
      const node = nodeIndex.get(zone.dataset.nodeId);
      if (node) return { type: 'zone', node, edge: zone.dataset.edge };
    }
    const divider = el.closest('.split-divider');
    if (divider) {
      const node = nodeIndex.get(divider.dataset.nodeId);
      if (node && node.type === 'split') return { type: 'divider', node };
    }
    const leaf = el.closest('.split-leaf');
    if (leaf) {
      const node = nodeIndex.get(leaf.dataset.nodeId);
      if (node && node.type === 'leaf') return { type: 'leaf', node };
    }
    return null;
  }

  function highlightDropTarget(x, y) {
    clearDropHighlight();
    const target = hitTest(x, y);
    if (!target) return;
    if (target.type === 'tabbar') {
      // Item 15: show the insertion line at the exact position between tabs.
      showTabInsertIndicator(target.node, x);
      return;
    }
    tabInsertion = null;
    let el = null;
    if (target.type === 'zone') {
      el = dockRoot.querySelector(
        '.drop-zone[data-node-id="' + target.node.nodeId + '"][data-edge="' + target.edge + '"]'
      );
    } else if (target.type === 'leaf') {
      el = dockRoot.querySelector('.split-leaf[data-node-id="' + target.node.nodeId + '"]');
    } else if (target.type === 'divider') {
      el = dockRoot.querySelector('.split-divider[data-node-id="' + target.node.nodeId + '"]');
    }
    if (el) el.classList.add('drop-target');
  }

  /**
   * Item 15: the insertion index in `leafNode`'s tab list for cursor x
   * (before/after each tab by its midpoint; after the last tab by default).
   */
  function tabInsertIndex(leafNode, x) {
    const leafEl = dockRoot.querySelector('.split-leaf[data-node-id="' + leafNode.nodeId + '"]');
    if (!leafEl) return 0;
    const tabs = Array.from(leafEl.querySelectorAll('.leaf-tab'));
    for (let i = 0; i < tabs.length; i++) {
      const r = tabs[i].getBoundingClientRect();
      if (x < r.left + r.width / 2) return i;
    }
    return tabs.length;
  }

  /**
   * Item 15: position the insertion indicator between the tabs of `leafNode`
   * based on the cursor's x position, and record the exact insertion index in
   * tabInsertion (the drop recomputes it from the release point).
   */
  function showTabInsertIndicator(leafNode, x) {
    const leafEl = dockRoot.querySelector('.split-leaf[data-node-id="' + leafNode.nodeId + '"]');
    if (!leafEl) return;
    const index = tabInsertIndex(leafNode, x);
    tabInsertion = { leafNode, index };
    if (!tabInsertIndicator) {
      tabInsertIndicator = document.createElement('div');
      tabInsertIndicator.className = 'tab-insert-indicator';
      document.body.appendChild(tabInsertIndicator);
    }
    const tabs = Array.from(leafEl.querySelectorAll('.leaf-tab'));
    const barRect = leafEl.querySelector('.leaf-tabbar').getBoundingClientRect();
    let left;
    if (index >= tabs.length) {
      left = tabs.length ? tabs[tabs.length - 1].getBoundingClientRect().right : barRect.left;
    } else {
      left = tabs[index].getBoundingClientRect().left;
    }
    tabInsertIndicator.style.left = left + 'px';
    tabInsertIndicator.style.top = barRect.top + 'px';
    tabInsertIndicator.style.height = barRect.height + 'px';
    tabInsertIndicator.classList.add('visible');
  }

  function clearDropHighlight() {
    document.querySelectorAll('.drop-target').forEach((el) => el.classList.remove('drop-target'));
    if (tabInsertIndicator) tabInsertIndicator.classList.remove('visible');
    tabInsertion = null;
  }

  // --- Floating panel move / resize ---
  function moveFloat(panelId, x, y) {
    const panel = panels.get(panelId);
    if (!panel) return;
    const r = panel.floatRect;
    r.x = clamp(x, 0, Math.max(0, window.innerWidth - r.w));
    r.y = clamp(y, 0, Math.max(0, window.innerHeight - r.h));
    const el = floatLayer.querySelector('.float-panel[data-panel-id="' + panelId + '"]');
    if (el) {
      el.style.left = r.x + 'px';
      el.style.top = r.y + 'px';
    }
  }

  function resizeFloat(panelId, x, y) {
    const panel = panels.get(panelId);
    if (!panel) return;
    const o = drag.origRect;
    const dx = x - drag.startX;
    const dy = y - drag.startY;
    let nx = o.x;
    let ny = o.y;
    let nw = o.w;
    let nh = o.h;
    const dir = drag.dir;
    if (dir.includes('e')) nw = o.w + dx;
    if (dir.includes('s')) nh = o.h + dy;
    if (dir.includes('w')) {
      nw = o.w - dx;
      nx = o.x + dx;
    }
    if (dir.includes('n')) {
      nh = o.h - dy;
      ny = o.y + dy;
    }
    nw = Math.max(MIN_FLOAT_W, nw);
    nh = Math.max(MIN_FLOAT_H, nh);
    if (dir.includes('w')) nx = o.x + (o.w - nw);
    if (dir.includes('n')) ny = o.y + (o.h - nh);
    panel.floatRect = { x: nx, y: ny, w: nw, h: nh };
    const el = floatLayer.querySelector('.float-panel[data-panel-id="' + panelId + '"]');
    if (el) {
      el.style.left = nx + 'px';
      el.style.top = ny + 'px';
      el.style.width = nw + 'px';
      el.style.height = nh + 'px';
    }
    callResize(panelId);
  }

  // --- Divider resize ---
  function resizeDivider(nodeId, x, y) {
    const node = nodeIndex.get(nodeId);
    if (!node || node.type !== 'split') return;
    const dividerEl = dockRoot.querySelector('.split-divider[data-node-id="' + nodeId + '"]');
    if (!dividerEl) return;
    const container = dividerEl.parentElement; // the .split-row / .split-col
    if (!container) return;
    const rect = container.getBoundingClientRect();
    if (node.orientation === 'row') {
      node.size = clamp(x - rect.left, MIN_SPLIT, Math.max(MIN_SPLIT, rect.width - MIN_SPLIT));
    } else {
      node.size = clamp(y - rect.top, MIN_SPLIT, Math.max(MIN_SPLIT, rect.height - MIN_SPLIT));
    }
    const aEl = container.children[0];
    if (aEl) aEl.style.flex = '0 0 ' + node.size + 'px';
    notifyResizeInSubtree(node);
  }

  // --- Window resize: re-fit visible panels ---
  function onWindowResize() {
    const visible = currentVisibleSet();
    for (const id of visible) callResize(id);
  }

  // ---------------------------------------------------------------------------
  // Event wiring (delegated, so DOM rebuilds don't lose listeners)
  // ---------------------------------------------------------------------------
  function wireEvents() {
    dockRoot.addEventListener('mousedown', onDockMouseDown);
    floatLayer.addEventListener('mousedown', onFloatMouseDown);
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
    window.addEventListener('resize', onWindowResize);

    const resetBtn = document.getElementById('btn-reset-layout');
    if (resetBtn) resetBtn.addEventListener('click', resetLayout);
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------
  window.Panels = {
    register,
    // P1.5: late registration (dynamic chat tabs).
    add,
    init,
    resetLayout,
    activate: activatePanel,
    dock: dockPanel,
    float: floatPanel,
    // Item 16: split a panel's area into two tabbed areas ('row' = side by
    // side, 'column' = stacked). The new area is an empty drop target.
    splitArea: (panelId, orientation) => {
      const found = findLeafContaining(root, panelId);
      if (found) splitArea(found.node, orientation === 'column' ? 'column' : 'row');
    },
    hide: hidePanel,
    show: showPanel,
    // P1.5: closable tabs (chat tabs) — per-tab hover-✕ close + live titles.
    close: closePanel,
    // Issue 5: full removal so a closed chat tab can be reopened fresh.
    remove: removePanel,
    setTitle,
    isVisible,
    getPanel: (id) => panels.get(id),
    // Compatibility shim: the new model is a split tree, not fixed regions.
    // Returns a map keyed by each leaf's active panelId -> { panels, activePanel }
    // so any legacy caller iterating "regions" still gets a sensible structure.
    getRegions: () => {
      const out = {};
      forEachLeaf(root, (leaf) => {
        out[leaf.panelId] = { panels: leaf.panels, activePanel: leaf.panelId };
      });
      return out;
    },
  };
})();
