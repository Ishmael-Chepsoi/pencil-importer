// ─────────────────────────────────────────────────────────────────────────────
// Pencil (.pen) Importer — Figma Plugin
// Follows the .pen 2.x schema (pen-schema.md ships with the Pencil editor).
// Nodes:   frame, group, rectangle, ellipse, polygon, path, text, icon,
//          ref (component instances), note / prompt / context,
//          browser / script placeholders
// Fills:   colour, linear / radial / angular gradients, image fills
//          (cover / contain / stretch + crop)
// Variables: a "Pencil variables" collection with one mode per theme
//          (e.g. Day / Night), linked to colours, sizes, spacing, radius,
//          strokes, shadows and text; frames with their own theme get that
//          mode. Turned off, every $variable is copied in as its value.
// Components: reusable nodes become main components on a "Pencil
//          components" page and refs become linked instances, with their
//          overrides set on the instance. Turned off, refs are expanded.
// Layout:  horizontal (default) / vertical / none, fit_content,
//          fill_container, absolute positioning, padding, gap, alignment
// Props:   corner radius, strokes (incl. per side), shadows, blurs,
//          opacity, rotation, visibility (enabled)
// ─────────────────────────────────────────────────────────────────────────────

figma.showUI(__html__, { width: 360, height: 760, title: 'Pencil Importer' });

// ── Forward console output to the UI panel ────────────────────────────────
(function() {
  var _log   = console.log.bind(console);
  var _warn  = console.warn.bind(console);
  var _error = console.error.bind(console);
  function relay(level, args) {
    var text = Array.prototype.map.call(args, function(a) {
      if (a instanceof Error) return (a.stack || String(a));
      try { return (typeof a === 'object') ? JSON.stringify(a) : String(a); } catch(_) { return String(a); }
    }).join(' ');
    figma.ui.postMessage({ type: 'log', level: level, text: text });
  }
  console.log   = function() { _log.apply(console, arguments);   relay('log',   arguments); };
  console.warn  = function() { _warn.apply(console, arguments);  relay('warn',  arguments); };
  console.error = function() { _error.apply(console, arguments); relay('error', arguments); };
})();

// ── Session state ─────────────────────────────────────────────────────────────
// 1. import_start  → the UI sends only the boards picked for this batch plus
//                    the components they use (`defs`). The plugin expands one
//                    board at a time to list the images / icons / fonts it
//                    needs (assets_needed), keeping no expanded copy.
// 2. image / icon  → the UI streams assets one at a time (avoids the message
//                    size limit)
// 3. assets_done   → each board is expanded again, built and released before
//                    the next one, so memory holds one board at a time.
// repair_start     → same asset round trip, but nothing is built: grey image
//                    placeholders in boards already on the page are filled in.
var _session = null;
var B = null;   // build state for the import in progress (fonts, assets, caches)

figma.ui.onmessage = function(msg) {
  if (msg.type === 'cancel') {
    figma.closePlugin();
    return;
  }
  if (msg.type === 'import_start') {
    startImport(msg.pen, msg.options || {});
    return;
  }
  if (msg.type === 'repair_start') {
    startRepair(msg.pen);
    return;
  }
  if (msg.type === 'image') {
    receiveImage(msg);
    return;
  }
  if (msg.type === 'icon') {
    if (_session && msg.svg) _session.icons[msg.key] = msg.svg;
    return;
  }
  if (msg.type === 'assets_done') {
    finishImport();
    return;
  }
};

function startImport(pen, options) {
  try {
    resetWarnings();
    if (!pen || !Array.isArray(pen.children)) throw new Error('This does not look like a .pen file (no "children" array).');
    var ctx = makeContext(pen);
    // Expand one board at a time just to list what it needs, then drop it:
    // a full expanded copy of a large file does not fit in plugin memory.
    var images = {}, icons = {}, fonts = {};
    for (var i = 0; i < pen.children.length; i++) {
      progress('Scanning ' + (pen.children[i].name || 'board') + '…', 2 + Math.round((i / pen.children.length) * 2));
      var one = expandTree([pen.children[i]], ctx, 0);
      collectAssets(one, ctx, images, icons);
      collectFontRequests(one, ctx, fonts);
      one = null;
    }
    _session = {
      ctx: ctx, boards: pen.children, options: options || {},
      fontReqs: Object.keys(fonts).map(function(k) { return fonts[k]; }),
      images: {}, icons: {}, pending: [],
    };
    figma.ui.postMessage({
      type: 'assets_needed',
      images: Object.keys(images),
      icons: Object.keys(icons).map(function(k) { return icons[k]; }),
    });
  } catch (err) {
    fail(err);
  }
}

function receiveImage(msg) {
  if (!_session) return;
  try {
    var img = figma.createImage(new Uint8Array(msg.bytes));
    var entry = { hash: img.hash, width: 0, height: 0 };
    _session.images[msg.name] = entry;
    _session.pending.push(img.getSizeAsync().then(function(s) {
      entry.width = s.width;
      entry.height = s.height;
    }).catch(function() {}));
  } catch (e) {
    warn('Image could not be decoded by Figma (PNG, JPEG and GIF are supported)', msg.name);
  }
}

async function finishImport() {
  var s = _session;
  _session = null;
  if (!s) return;
  try {
    await Promise.all(s.pending);
    var stats = s.mode === 'repair' ? await runRepair(s)
              : await runImport(s.boards, s.ctx, s.images, s.icons, s.fontReqs, s.options);
    reportWarnings();
    figma.ui.postMessage({ type: 'done', stats: stats });
  } catch (err) {
    fail(err);
  } finally {
    B = null;
  }
}

function fail(err) {
  console.error(err);
  figma.ui.postMessage({ type: 'error', message: String((err && err.message) || err) });
}

function progress(label, pct) {
  figma.ui.postMessage({ type: 'progress', label: label, pct: pct });
}

function tick() {
  return new Promise(function(r) { setTimeout(r, 0); });
}

// ─────────────────────────────────────────────────────────────────────────────
// WARNINGS (aggregated so a 30k-node file doesn't flood the log)
// ─────────────────────────────────────────────────────────────────────────────

var _warnings = {};

function resetWarnings() { _warnings = {}; }

function warn(message, detail) {
  var w = _warnings[message] || (_warnings[message] = { count: 0, samples: [] });
  w.count++;
  if (detail != null) {
    var d = String(detail);
    if (w.samples.length < 6 && w.samples.indexOf(d) < 0) w.samples.push(d);
  }
}

function reportWarnings() {
  Object.keys(_warnings).forEach(function(m) {
    var w = _warnings[m];
    console.warn(m + (w.count > 1 ? ' (×' + w.count + ')' : '') + (w.samples.length ? ': ' + w.samples.join(', ') : ''));
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// ENTRY POINT
// ─────────────────────────────────────────────────────────────────────────────

async function runImport(boards, ctx, images, icons, fontReqs, options) {
  options = options || {};
  B = {
    images: images,
    icons: icons,
    fonts: null,
    iconTemplates: {},
    groupOffsets: {},
    cropFixups: [],
    layers: 0,
    failed: 0,
    rootCtx: ctx,
    // Figma variables (setupVariables)
    vars: null, varById: {}, collection: null, modeIds: {}, modeAxes: [], allAxes: [], fieldOk: {},
    // Figma components (setupComponentPage)
    components: !!options.components, compIndex: new Map(), building: {}, compPage: null, compCursor: null,
    stats: { variables: 0, modes: 0, components: 0, instances: 0, plain: 0 },
  };

  // 1. Resolve every font the boards use against what Figma has, then load them
  progress('Loading fonts…', 10);
  B.fonts = await prepareFonts(fontReqs);

  // 2. Variables and the components page (later batches reuse both)
  if (options.variables) {
    progress('Creating variables…', 12);
    await setupVariables(ctx);
  }
  if (B.components) await setupComponentPage();

  // 3. Build and release one board at a time (optionally one page each)
  var created = [];
  var lastPage = figma.currentPage;
  for (var i = 0; i < boards.length; i++) {
    var raw = boards[i];
    progress('Building ' + (raw.name || raw.type || 'layer') + ' (' + (i + 1) + ' / ' + boards.length + ')…',
      14 + Math.round((i / boards.length) * 82));
    await tick();
    if (options.perPage) {
      var page = figma.createPage();
      page.name = String(raw.name || 'Board').slice(0, 120);
      await figma.setCurrentPageAsync(page);
      lastPage = page;
      created = [];   // only zoom to what is on the page left open at the end
    }
    // With components on, refs become instances as they are built; otherwise expand them first
    var n = B.components ? raw : expandTree([raw], ctx, 0)[0];
    if (!n) continue;
    var node = createNode(n, ctx, null);
    n = null;   // let the expanded copy go before the next board
    if (node) {
      figma.currentPage.appendChild(node);
      setPosition(node, num(raw.x, ctx, 0), num(raw.y, ctx, 0));
      created.push(node);
      // Crops that depend on final (laid-out) sizes
      applyCropFixups();
    }
    // Icon templates live on the page that was current when they were made:
    // drop them after each board so none are left behind on another page
    removeIconTemplates();
    try { figma.commitUndo(); } catch (_) {}
  }

  // 4. Clean up and zoom
  removeIconTemplates();
  if (created.length > 0) figma.viewport.scrollAndZoomIntoView(created);
  figma.notify('✅ Pencil import complete — ' + B.layers + ' layers', { timeout: 4000 });
  var st = B.stats;
  return {
    layers: B.layers, failed: B.failed, boards: boards.length, warnings: Object.keys(_warnings).length,
    variables: st.variables, modes: st.modes, components: st.components, instances: st.instances, plain: st.plain,
  };
}

function removeIconTemplates() {
  Object.keys(B.iconTemplates).forEach(function(k) {
    var t = B.iconTemplates[k];
    if (t && !t.removed) t.remove();
  });
  B.iconTemplates = {};
}

// ─────────────────────────────────────────────────────────────────────────────
// REPAIR (grey image placeholders left by an earlier import)
// Boards on the current page are matched to the picked .pen boards by name
// and walked side by side with their expanded copy; only fills that are still
// the grey placeholder are replaced, so nothing else on the page changes.
// ─────────────────────────────────────────────────────────────────────────────

function isGreyPlaceholder(p) {
  return !!p && p.type === 'SOLID' && !!p.color &&
    Math.abs(p.color.r - 0.85) < 1e-4 && Math.abs(p.color.g - 0.85) < 1e-4 && Math.abs(p.color.b - 0.85) < 1e-4;
}

async function startRepair(pen) {
  try {
    resetWarnings();
    if (!pen || !Array.isArray(pen.children)) throw new Error('This does not look like a .pen file (no "children" array).');
    var ctx = makeContext(pen);
    var jobs = [], images = {}, matched = 0, notFound = [];
    for (var i = 0; i < pen.children.length; i++) {
      var raw = pen.children[i];
      var name = raw.name || 'Frame';
      progress('Looking for grey images in ' + name + '…', 2 + Math.round((i / pen.children.length) * 6));
      await tick();
      // Off-canvas frames are leftover icon templates, never boards
      var targets = figma.currentPage.children.filter(function(f) {
        return f.name === name && f.x > -50000 && f.y > -50000;
      });
      if (!targets.length) { notFound.push(name); continue; }
      matched += targets.length;
      var n = expandTree([raw], ctx, 0)[0];
      targets.forEach(function(f) { findPlaceholders(n, f, ctx, jobs, images); });
      n = null;
    }
    resetWarnings();   // the scan's own "image missing" notes are expected
    _session = {
      mode: 'repair', ctx: ctx, jobs: jobs, matched: matched, notFound: notFound,
      images: {}, icons: {}, pending: [],
    };
    figma.ui.postMessage({ type: 'assets_needed', images: Object.keys(images), icons: [] });
  } catch (err) {
    fail(err);
  }
}

function findPlaceholders(n, f, ctx, jobs, images) {
  if (!n || !f) return;
  var c = withTheme(ctx, n);
  if ('fills' in f && Array.isArray(f.fills) && f.fills.some(isGreyPlaceholder)) {
    var slots = placeholderSlots(n, f, c);
    if (slots.length) {
      jobs.push({ id: f.id, slots: slots });
      slots.forEach(function(s) { images[normUrl(s.paint.url)] = true; });
    }
  }
  var kids = Array.isArray(n.children) ? n.children : [];
  if (!kids.length || !('children' in f)) return;
  // Layers that failed or were skipped have no Figma node: pair in order by name
  var figKids = f.children, j = 0;
  for (var i = 0; i < kids.length && j < figKids.length; i++) {
    var k = kids[i];
    if (!k || typeof k !== 'object') continue;
    if (k.name && figKids[j].name !== k.name) continue;
    findPlaceholders(k, figKids[j], c, jobs, images);
    j++;
  }
}

/** Grey fills on `f` that stand for an image paint of `n`, by paint index. */
function placeholderSlots(n, f, ctx) {
  var raw = n.type === 'image' ? { type: 'image', url: n.url || n.src || '', mode: n.mode, transform: n.transform } : n.fill;
  if (raw == null) return [];
  var list = Array.isArray(raw) ? raw : [raw];
  // Rebuild the paint list the import made (B is null here, so every image
  // paint comes out as the placeholder) to line it up with f.fills
  var made = [];
  for (var i = 0; i < list.length; i++) {
    if (parsePaint(list[i], ctx, null, made.length)) made.push(resolve(list[i], ctx));
  }
  if (made.length !== f.fills.length) return [];
  var slots = [];
  for (var k = 0; k < made.length; k++) {
    var v = made[k];
    if (v && typeof v === 'object' && v.type === 'image' && isGreyPlaceholder(f.fills[k])) {
      // Variables resolved now: the expanded board (and its themes) is not kept
      slots.push({ index: k, paint: {
        type: 'image', url: str(v.url, ctx), mode: str(v.mode, ctx), transform: v.transform,
        opacity: num(v.opacity, ctx, null), blendMode: resolve(v.blendMode, ctx),
      } });
    }
  }
  return slots;
}

async function runRepair(s) {
  B = {
    images: s.images, icons: {}, fonts: null, iconTemplates: {},
    groupOffsets: {}, cropFixups: [], layers: 0, failed: 0,
  };
  var fixed = 0, still = 0;
  for (var i = 0; i < s.jobs.length; i++) {
    if (i % 25 === 0) {
      progress('Placing images (' + (i + 1) + ' / ' + s.jobs.length + ')…', 14 + Math.round((i / s.jobs.length) * 82));
      await tick();
    }
    var job = s.jobs[i];
    var node = await figma.getNodeByIdAsync(job.id);
    if (!node || node.removed || !('fills' in node) || !Array.isArray(node.fills)) continue;
    var fills = JSON.parse(JSON.stringify(node.fills));
    var changed = false;
    job.slots.forEach(function(slot) {
      if (!isGreyPlaceholder(fills[slot.index])) return;
      var p = parsePaint(slot.paint, s.ctx, { node: node, prop: 'fills' }, slot.index);
      if (p && p.type === 'IMAGE') { fills[slot.index] = p; fixed++; changed = true; }
      else still++;
    });
    if (changed) node.fills = fills;
  }
  applyCropFixups();
  try { figma.commitUndo(); } catch (_) {}
  return { repair: true, fixed: fixed, missing: still, boards: s.matched, notFound: s.notFound };
}

// ─────────────────────────────────────────────────────────────────────────────
// VARIABLES & THEMES
// ─────────────────────────────────────────────────────────────────────────────

var hasOwn = Object.prototype.hasOwnProperty;

function makeContext(pen) {
  // Default theme = first value of every theme axis
  var theme = {};
  var themes = pen.themes || {};
  Object.keys(themes).forEach(function(axis) {
    if (Array.isArray(themes[axis]) && themes[axis].length) theme[axis] = themes[axis][0];
  });
  var index = new Map();
  indexNodes(pen.children, index);
  // Components the picked boards use but that live on other boards
  if (Array.isArray(pen.defs)) indexNodes(pen.defs, index);
  return { vars: pen.variables || {}, theme: theme, themes: themes, index: index };
}

function indexNodes(nodes, index) {
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i];
    if (!n || typeof n !== 'object') continue;
    if (n.id != null && !index.has(n.id)) index.set(n.id, n);
    if (Array.isArray(n.children)) indexNodes(n.children, index);
  }
}

/** A node's `theme` applies to its whole subtree. */
function withTheme(ctx, n) {
  if (!n.theme || typeof n.theme !== 'object') return ctx;
  return Object.assign({}, ctx, { theme: Object.assign({}, ctx.theme, n.theme) });
}

/** Resolves "$name" references (recursively, theme-aware). Other values pass through. */
function resolve(value, ctx, depth) {
  depth = depth || 0;
  if (typeof value !== 'string' || value.charAt(0) !== '$' || depth > 16) return value;
  var entry = hasOwn.call(ctx.vars, value.slice(1)) ? ctx.vars[value.slice(1)] : null;
  if (entry == null) {
    warn('Unknown variable', value);
    return undefined;
  }
  var v = (typeof entry === 'object' && !Array.isArray(entry) && 'value' in entry) ? entry.value : entry;
  if (Array.isArray(v)) v = pickThemed(v, ctx.theme);
  return resolve(v, ctx, depth + 1);
}

/** Picks the themed value whose theme matches best (most matching axes wins). */
function pickThemed(list, theme) {
  var best = null, bestScore = -1;
  for (var i = 0; i < list.length; i++) {
    var item = list[i];
    if (!item || typeof item !== 'object') continue;
    var t = item.theme || {};
    var keys = Object.keys(t);
    var matches = keys.every(function(k) { return theme[k] === t[k]; });
    if (matches && keys.length >= bestScore) { best = item; bestScore = keys.length; }
  }
  if (!best) best = list[0];
  return best && typeof best === 'object' ? best.value : best;
}

function isVarRef(value, ctx) {
  return typeof value === 'string' && value.charAt(0) === '$' && hasOwn.call(ctx.vars, value.slice(1));
}

function num(value, ctx, fallback) {
  var v = resolve(value, ctx);
  if (typeof v === 'number' && isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && isFinite(Number(v))) return Number(v);
  return fallback;
}

function bool(value, ctx, fallback) {
  var v = resolve(value, ctx);
  if (typeof v === 'boolean') return v;
  if (v === 'true') return true;
  if (v === 'false') return false;
  return fallback;
}

function str(value, ctx) {
  var v = resolve(value, ctx);
  return v == null ? null : String(v);
}

function deepClone(v) {
  return v == null ? v : JSON.parse(JSON.stringify(v));
}

// ─────────────────────────────────────────────────────────────────────────────
// FIGMA VARIABLES
// The file's variables become one "Pencil variables" collection with a mode
// per theme combination (one axis such as Day / Night gives two modes); a
// value that points at another variable becomes an alias. Nodes are then
// linked to the variable instead of getting its value (varFor, bindField),
// and a node with its own `theme` gets that mode. Later batches reuse the
// collection and its modes by name. Where the Figma plan refuses a mode,
// nodes in that theme get plain values (ctx.noBind).
// ─────────────────────────────────────────────────────────────────────────────

var VAR_COLLECTION = 'Pencil variables';
var VAR_TYPES = { color: 'COLOR', number: 'FLOAT', string: 'STRING', boolean: 'BOOLEAN' };
var PROBE_NAME = 'pencil-import-probe';

async function setupVariables(ctx) {
  var defs = ctx.vars || {};
  var names = Object.keys(defs);
  if (!names.length) return;

  var themes = ctx.themes || {};
  var axes = Object.keys(themes).filter(function(a) { return Array.isArray(themes[a]) && themes[a].length; });
  var modeAxes = axes;
  var combos = themeCombos(themes, axes, ctx.theme);
  if (combos.length > 16) {
    warn('Too many theme combinations for Figma modes: only the first theme axis became modes', axes.slice(1).join(', '));
    modeAxes = axes.slice(0, 1);
    combos = themeCombos(themes, modeAxes, ctx.theme);
  }
  B.allAxes = axes;
  B.modeAxes = modeAxes;

  var cols = await figma.variables.getLocalVariableCollectionsAsync();
  var col = cols.filter(function(c) { return c.name === VAR_COLLECTION; })[0];
  var isNew = !col;
  if (isNew) col = figma.variables.createVariableCollection(VAR_COLLECTION);
  B.collection = col;

  combos.forEach(function(t, i) {
    var name = modeAxes.map(function(a) { return t[a]; }).join(' · ') || 'Default';
    var found = col.modes.filter(function(m) { return m.name === name; })[0];
    var id = found ? found.modeId : null;
    if (!id && isNew && i === 0) {
      id = col.modes[0].modeId;   // the new collection's "Mode 1" becomes the default theme
      col.renameMode(id, name);
    }
    if (!id) {
      try { id = col.addMode(name); }
      catch (e) { warn('Your Figma plan allows fewer modes than the file has themes; boards in these themes get fixed values', name); }
    }
    if (id) B.modeIds[modeKey(t)] = id;
  });

  var existing = {};
  (await figma.variables.getLocalVariablesAsync()).forEach(function(v) {
    if (v.variableCollectionId === col.id) existing[v.name] = v;
  });
  if (existing[PROBE_NAME]) existing[PROBE_NAME].remove();   // left by an interrupted run

  // 1. Every variable first, so an alias can point at any of them
  B.vars = {};
  names.forEach(function(name) {
    var def = defs[name];
    var type = VAR_TYPES[def && def.type] || inferVarType(def);
    if (!type) {
      warn('Variable of unknown type kept as fixed values', name);
      return;
    }
    var fname = String(name).replace(/[.{}]/g, '_');
    var v = existing[fname];
    try {
      if (v && v.resolvedType !== type) {
        warn('The file already has a variable with this name but another type; its values stay fixed', name);
        return;
      }
      if (!v) {
        v = figma.variables.createVariable(fname, col, type);
        if (type === 'COLOR') v.scopes = ['ALL_FILLS', 'STROKE_COLOR', 'EFFECT_COLOR'];
      }
    } catch (e) {
      warn('Variable could not be created; its values stay fixed', name + ': ' + (e && e.message || e));
      return;
    }
    B.vars[name] = v;
    B.varById[v.id] = v;
  });

  // 2. Its value in each mode (an alias where it points at another variable)
  names.forEach(function(name) {
    var v = B.vars[name];
    if (!v) return;
    combos.forEach(function(t) {
      var modeId = B.modeIds[modeKey(t)];
      if (!modeId) return;
      var raw = themedValue(defs[name], t);
      try {
        v.setValueForMode(modeId, figmaValue(name, raw, v.resolvedType, ctx, t, true));
      } catch (e) {
        // e.g. an alias loop: fall back to the value itself
        try { v.setValueForMode(modeId, figmaValue(name, raw, v.resolvedType, ctx, t, false)); }
        catch (e2) { warn('Variable value could not be set', name + ': ' + (e2 && e2.message || e2)); }
      }
    });
  });
  B.stats.variables = Object.keys(B.vars).length;
  B.stats.modes = Object.keys(B.modeIds).length;
  probeFields(col);
}

/** Every combination of the given axes' values; other axes keep their default. */
function themeCombos(themes, axes, defaults) {
  var combos = [Object.assign({}, defaults)];
  axes.forEach(function(a) {
    var next = [];
    combos.forEach(function(c) {
      themes[a].forEach(function(val) {
        var t = Object.assign({}, c);
        t[a] = val;
        next.push(t);
      });
    });
    combos = next;
  });
  return combos;
}

function modeKey(theme) {
  return B.modeAxes.map(function(a) { return String(theme[a]); }).join('\u0001');
}

/** The Figma mode for a theme, or null when it has none. */
function modeFor(theme) {
  var def = B.rootCtx.theme;
  for (var i = 0; i < B.allAxes.length; i++) {
    var a = B.allAxes[i];
    if (B.modeAxes.indexOf(a) < 0 && theme[a] !== def[a]) return null;   // an axis that is not a mode
  }
  return B.modeIds[modeKey(theme)] || null;
}

function themedValue(def, theme) {
  var v = (def && typeof def === 'object' && !Array.isArray(def) && 'value' in def) ? def.value : def;
  return Array.isArray(v) ? pickThemed(v, theme) : v;
}

function inferVarType(def) {
  var v = themedValue(def, {});
  if (typeof v === 'boolean') return 'BOOLEAN';
  if (typeof v === 'number') return 'FLOAT';
  if (typeof v === 'string') return parseColor(v) ? 'COLOR' : 'STRING';
  return null;
}

/** A Pencil variable value as Figma's, for one mode. */
function figmaValue(name, raw, type, ctx, theme, allowAlias) {
  if (allowAlias && typeof raw === 'string' && raw.charAt(0) === '$' && raw.slice(1) !== name) {
    var other = hasOwn.call(B.vars, raw.slice(1)) ? B.vars[raw.slice(1)] : null;
    if (other && other.resolvedType === type) return figma.variables.createVariableAlias(other);
  }
  var lit = resolve(raw, { vars: ctx.vars, theme: theme, index: ctx.index });
  if (type === 'COLOR') {
    var c = parseColor(lit);
    if (!c) throw new Error('not a colour: ' + lit);
    return { r: c.r, g: c.g, b: c.b, a: c.a };
  }
  if (type === 'FLOAT') {
    var n = typeof lit === 'number' ? lit : Number(lit);
    if (!isFinite(n)) throw new Error('not a number: ' + lit);
    return n;
  }
  if (type === 'BOOLEAN') return lit === true || lit === 'true';
  return lit == null ? '' : String(lit);
}

/**
 * Checks once per import that Figma links a variable on the fields whose
 * units could differ from Pencil's (opacity 0–1, font size and letter
 * spacing in px, font family), with a throwaway variable and layer.
 */
function probeFields(col) {
  var modes = Object.keys(B.modeIds).map(function(k) { return B.modeIds[k]; });
  if (!modes.length) return;
  function probe(field, type, value, make, check) {
    var v = null, node = null, ok = false;
    try {
      v = figma.variables.createVariable(PROBE_NAME, col, type);
      modes.forEach(function(m) { v.setValueForMode(m, value); });
      node = make();
      node.setBoundVariable(field, v);
      ok = boundId(node, field) === v.id && check(node);
    } catch (_) {
      ok = false;
    }
    if (node && !node.removed) node.remove();
    if (v) try { v.remove(); } catch (_) {}
    B.fieldOk[field] = ok;
  }
  function text() {
    var t = figma.createText();
    t.fontName = { family: 'Inter', style: 'Regular' };
    t.characters = 'Ag';
    return t;
  }
  probe('opacity', 'FLOAT', 0.5, function() { return figma.createRectangle(); },
    function(n) { return Math.abs(n.opacity - 0.5) < 0.01; });
  probe('fontSize', 'FLOAT', 21, text, function(n) { return n.fontSize === 21; });
  probe('letterSpacing', 'FLOAT', 2, text, function(n) {
    var ls = n.letterSpacing;
    return !!ls && ls.unit === 'PIXELS' && Math.abs(ls.value - 2) < 0.01;
  });
  probe('fontFamily', 'STRING', 'Inter', text, function(n) { return n.fontName.family === 'Inter'; });
}

var FIELD_TYPES = { visible: 'BOOLEAN', characters: 'STRING', fontFamily: 'STRING' };

/** The Figma variable a raw "$name" value links to (null: use the value). */
function varFor(raw, ctx, type) {
  if (!B || !B.vars || ctx.noBind || typeof raw !== 'string' || raw.charAt(0) !== '$') return null;
  var v = hasOwn.call(B.vars, raw.slice(1)) ? B.vars[raw.slice(1)] : null;
  return v && v.resolvedType === type ? v : null;
}

/** Links a node field to the variable behind `raw`; the value already set stays if it can't. */
function bindField(node, field, raw, ctx) {
  var v = varFor(raw, ctx, FIELD_TYPES[field] || 'FLOAT');
  if (!v) return;
  if (B.fieldOk[field] === false) {
    warn('Figma does not take a variable here, so these values stay fixed', field);
    return;
  }
  try {
    node.setBoundVariable(field, v);
  } catch (e) {
    warn('A variable could not be linked, so its value stays fixed', field + ' ← ' + raw);
  }
}

function bindPaint(paint, v) {
  if (!v) return paint;
  try {
    // The variable carries the alpha, so the paint itself stays opaque
    return figma.variables.setBoundVariableForPaint(Object.assign({}, paint, { opacity: 1 }), 'color', v);
  } catch (e) {
    warn('A colour variable could not be linked, so its value stays fixed', v.name);
    return paint;
  }
}

function bindEffect(effect, field, raw, ctx, type) {
  var v = varFor(raw, ctx, type);
  if (!v) return effect;
  try {
    return figma.variables.setBoundVariableForEffect(effect, field, v);
  } catch (e) {
    warn('A shadow variable could not be linked, so its value stays fixed', field + ' ← ' + raw);
    return effect;
  }
}

/** Sets fills / strokes; if Figma refuses variables on gradient stops, they get plain colours. */
function assignPaints(node, prop, paints) {
  try {
    node[prop] = paints;
    return;
  } catch (e) {
    if (!paints.some(hasStopVars)) throw e;
  }
  node[prop] = paints.map(function(p) {
    if (!hasStopVars(p)) return p;
    return Object.assign({}, p, { gradientStops: p.gradientStops.map(function(s) {
      return { position: s.position, color: s.color };
    }) });
  });
  warn('Gradient colours could not be linked to variables (fixed colours kept)');
}

function hasStopVars(p) {
  return !!p && Array.isArray(p.gradientStops) && p.gradientStops.some(function(s) { return !!s.boundVariables; });
}

// ─────────────────────────────────────────────────────────────────────────────
// COMPONENT INSTANCES (type: "ref")
// Each instance is replaced by a copy of its component with the instance's
// own properties applied to the root and `descendants` applied inside:
//   "childId"            → property overrides for that descendant
//   "nestedRefId/childId" → reaches into a nested instance
//   "Unique name"        → same as an id when the name is unique
//   override with `type` → the descendant is replaced by that node tree
// ─────────────────────────────────────────────────────────────────────────────

var REF_OWN_KEYS = { type: 1, ref: 1, descendants: 1, id: 1, reusable: 1 };

function expandTree(nodes, ctx, depth) {
  var out = [];
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i];
    if (!n || typeof n !== 'object') continue;
    if (n.type === 'ref') {
      var inst = instantiate(n, ctx, {}, depth);
      if (inst) out.push(inst);
      continue;
    }
    var copy = Object.assign({}, n);
    if (Array.isArray(n.children)) copy.children = expandTree(n.children, ctx, depth);
    out.push(copy);
  }
  return out;
}

function rootOverrides(refNode) {
  var o = {};
  for (var k in refNode) {
    if (hasOwn.call(refNode, k) && !REF_OWN_KEYS[k]) o[k] = refNode[k];
  }
  return o;
}

function instantiate(refNode, ctx, outerDesc, depth) {
  if (depth > 40) {
    warn('Component nesting too deep (circular ref?)', refNode.ref);
    return null;
  }
  var target = ctx.index.get(refNode.ref);
  if (!target) {
    warn('Component not found for instance', (refNode.name || refNode.id) + ' → ' + refNode.ref);
    return null;
  }
  var desc = Object.assign({}, refNode.descendants || {}, outerDesc);

  // A component whose root is itself an instance: fold this instance into it
  if (target.type === 'ref') {
    var folded = Object.assign({}, target, rootOverrides(refNode), {
      id: refNode.id,
      descendants: Object.assign({}, target.descendants || {}, desc),
    });
    return instantiate(folded, ctx, {}, depth + 1);
  }

  var clone = deepClone(target);
  delete clone.reusable;
  delete clone.x;
  delete clone.y;
  Object.assign(clone, deepClone(rootOverrides(refNode)));
  clone.id = refNode.id;
  if (Array.isArray(clone.children)) {
    clone.children = applyOverrides(clone.children, desc, nameScope(clone, desc), ctx, depth);
  }
  return clone;
}

/** Override keys that aren't ids may be unique node names. */
function nameScope(root, desc) {
  var ids = {}, names = {};
  (function scan(nodes) {
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (!n || typeof n !== 'object') continue;
      if (n.id != null) ids[n.id] = 1;
      if (n.name != null) names[n.name] = (names[n.name] || 0) + 1;
      if (Array.isArray(n.children)) scan(n.children);
    }
  })(root.children || []);
  var byName = {};
  for (var k in desc) {
    if (hasOwn.call(desc, k) && k.indexOf('/') < 0 && !ids[k] && names[k] === 1) byName[k] = 1;
  }
  return byName;
}

function applyOverrides(children, desc, byName, ctx, depth) {
  var out = [];
  for (var i = 0; i < children.length; i++) {
    var node = children[i];
    if (!node || typeof node !== 'object') continue;
    var key = (node.id != null && hasOwn.call(desc, node.id)) ? node.id
            : (node.name != null && byName[node.name]) ? node.name : null;
    var n = node;
    if (key !== null && desc[key] && typeof desc[key] === 'object') {
      var ov = desc[key];
      if (ov.type) {
        n = deepClone(ov);                       // replacement
        if (n.id == null) n.id = node.id;
      } else {
        n = Object.assign({}, node, deepClone(ov));  // property overrides
        if (ov.descendants && node.descendants) {
          n.descendants = Object.assign({}, node.descendants, ov.descendants);
        }
      }
    }
    if (n.type === 'ref') {
      // Overrides addressed to "thisInstance/…" belong to the nested instance
      var nested = {};
      var prefix = node.id + '/';
      for (var k in desc) {
        if (hasOwn.call(desc, k) && k.indexOf(prefix) === 0) nested[k.slice(prefix.length)] = desc[k];
      }
      var inst = instantiate(n, ctx, nested, depth + 1);
      if (inst) out.push(inst);
      continue;
    }
    if (Array.isArray(n.children)) {
      if (n === node) n = Object.assign({}, node);
      n.children = applyOverrides(n.children, desc, byName, ctx, depth);
    }
    out.push(n);
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// FIGMA COMPONENTS
// A reusable node becomes a main component on the "Pencil components" page
// the first time it is used. Each ref becomes an instance: the ref is also
// built as a plain copy (instantiate + createNode, as with components off),
// and the instance is made to look like it, layer by layer (syncTree), so
// only real differences become overrides. When an override changes what is
// inside (a replaced layer, other children, another icon), the plain copy is
// kept instead. Components already on that page are reused by their id.
// ─────────────────────────────────────────────────────────────────────────────

var COMP_PAGE = 'Pencil components';
var REF_BARE_KEYS = { type: 1, ref: 1, id: 1, name: 1, x: 1, y: 1, layoutPosition: 1 };

async function setupComponentPage() {
  var page = figma.root.children.filter(function(p) { return p.name === COMP_PAGE; })[0];
  if (!page) {
    page = figma.createPage();
    page.name = COMP_PAGE;
  }
  await page.loadAsync();
  var bottom = 0;
  page.children.forEach(function(n) {
    if (n.type === 'COMPONENT') {
      var id = n.getPluginData('penId');
      if (id) B.compIndex.set(id, n);
    }
    bottom = Math.max(bottom, n.y + n.height);
  });
  B.compPage = page;
  B.compCursor = { x: 0, y: page.children.length ? bottom + 200 : 0, rowH: 0 };
}

function placeComponent(comp) {
  var cur = B.compCursor;
  if (cur.x > 0 && cur.x + comp.width > 8000) {
    cur.x = 0;
    cur.y += cur.rowH + 120;
    cur.rowH = 0;
  }
  B.compPage.appendChild(comp);
  comp.x = cur.x;
  comp.y = cur.y;
  cur.x += comp.width + 120;
  cur.rowH = Math.max(cur.rowH, comp.height);
}

/** The main component for a reusable node, made on first use (null: use plain copies). */
function getComponent(id, parent) {
  if (B.compIndex.has(id)) return B.compIndex.get(id);
  var target = B.rootCtx.index.get(id);
  if (!target) return null;
  var label = target.name || id;
  if (B.building[id]) {
    warn('Component contains itself (circular ref): kept as plain copies', label);
    return null;
  }
  B.building[id] = true;
  var comp = null, node = null;
  try {
    var def = Object.assign({}, target);
    delete def.reusable;
    delete def.x;
    delete def.y;
    // Built in the default theme, at the size of its first use; instances
    // in another theme follow their frame's mode
    node = createNode(def, B.rootCtx, parent);
    if (node && node.type === 'INSTANCE') node = node.detachInstance();   // a variant of another component
    if (node && node.type === 'FRAME') {
      comp = figma.createComponentFromNode(node);
      node = null;
      comp.name = target.name || comp.name;
      comp.setPluginData('penId', id);
      placeComponent(comp);
      B.stats.components++;
    } else if (node) {
      warn('Only frames become components here; uses of this one are plain copies', label);
    }
  } catch (e) {
    warn('Component could not be created; its uses are plain copies', label + ': ' + (e && e.message || e));
    comp = null;
  }
  if (node && !node.removed) node.remove();
  delete B.building[id];
  B.compIndex.set(id, comp);
  return comp;
}

/** A ref, or a reusable node on its own board, as a linked instance (or a plain copy). */
function createInstanceNode(n, ctx, parent) {
  var refNode = n.reusable === true ? { type: 'ref', ref: n.id, id: n.id, name: n.name } : n;
  var comp = getComponent(refNode.ref, parent);
  var before = B.layers;
  function plainCopy() {
    var e = instantiate(refNode, ctx, {}, 0);
    return e ? createNode(e, ctx, parent) : null;
  }
  if (!comp) {
    var p = plainCopy();
    if (p) { B.layers--; B.stats.plain++; }   // createNode counted it; the caller counts it again
    return p;
  }

  // Nothing to override: the instance as it is
  if (isBareRef(refNode) && !ctx.noBind && sameTheme(ctx.theme, B.rootCtx.theme) && !fillsParent(effective(refNode, ctx), ctx)) {
    var quick = comp.createInstance();
    if (refNode.name && refNode.name !== comp.name) quick.name = refNode.name;
    B.stats.instances++;
    return quick;
  }

  var copy = plainCopy();
  if (!copy) return null;
  var inst = comp.createInstance(), why = null;
  try {
    if (!syncTree(inst, copy, true)) why = 'its overrides change what is inside it';
  } catch (e) {
    why = String(e && e.message || e);
  }
  if (!why) {
    copy.remove();
    B.layers = before;
    B.stats.instances++;
    return inst;
  }
  inst.remove();
  B.layers--;
  B.stats.plain++;
  warn('Instance kept as a plain copy', (refNode.name || refNode.id) + ' (' + why + ')');
  return copy;
}

function isBareRef(r) {
  for (var k in r) {
    if (!hasOwn.call(r, k) || REF_BARE_KEYS[k]) continue;
    if (k === 'descendants' && r.descendants && typeof r.descendants === 'object' && !Object.keys(r.descendants).length) continue;
    return false;
  }
  return true;
}

function sameTheme(a, b) {
  return Object.keys(Object.assign({}, a, b)).every(function(k) { return a[k] === b[k]; });
}

function fillsParent(n, ctx) {
  return sizeSpec(n.width, ctx).kind === 'fill' || sizeSpec(n.height, ctx).kind === 'fill';
}

/** What a parent needs of a child (position, size, absolute): a ref's own values over its component's. */
function effective(n, ctx) {
  if (!B || !B.components || !n || n.type !== 'ref') return n;
  var own = rootOverrides(n), t = ctx.index.get(n.ref), guard = 0;
  while (t && t.type === 'ref' && guard++ < 40) {
    own = Object.assign(rootOverrides(t), own);
    t = ctx.index.get(t.ref);
  }
  if (!t) return n;
  var m = Object.assign({}, t, own);
  delete m.children;
  delete m.reusable;
  m.x = n.x;
  m.y = n.y;
  return m;
}

// ── Instance ← plain copy ─────────────────────────────────────────────────

var FRAMEISH = { FRAME: 1, COMPONENT: 1, INSTANCE: 1 };
// In this order: layout before padding, font before characters
var SYNC_PROPS = ['name', 'visible', 'opacity',
  'layoutMode', 'primaryAxisAlignItems', 'counterAxisAlignItems', 'itemSpacing',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'clipsContent', 'strokesIncludedInLayout',
  'fills', 'strokes', 'strokeWeight', 'strokeTopWeight', 'strokeRightWeight', 'strokeBottomWeight', 'strokeLeftWeight',
  'strokeAlign', 'strokeCap', 'strokeJoin', 'effects',
  'topLeftRadius', 'topRightRadius', 'bottomRightRadius', 'bottomLeftRadius', 'cornerRadius',
  'arcData', 'pointCount', 'vectorPaths',
  'fontName', 'fontFamily', 'fontSize', 'characters', 'letterSpacing', 'lineHeight',
  'textAlignHorizontal', 'textAlignVertical', 'textDecoration', 'hyperlink', 'textAutoResize'];
// Fields that can carry a variable link (fontFamily is only a link, not a property)
var BINDABLE = {
  itemSpacing: 1, paddingTop: 1, paddingRight: 1, paddingBottom: 1, paddingLeft: 1,
  topLeftRadius: 1, topRightRadius: 1, bottomRightRadius: 1, bottomLeftRadius: 1, cornerRadius: 1,
  strokeWeight: 1, strokeTopWeight: 1, strokeRightWeight: 1, strokeBottomWeight: 1, strokeLeftWeight: 1,
  opacity: 1, visible: 1, characters: 1, fontSize: 1, fontFamily: 1, letterSpacing: 1,
};

function sameKind(a, b) {
  return a.type === b.type || (!!FRAMEISH[a.type] && !!FRAMEISH[b.type]);
}

/**
 * Makes instance layer `dst` look like the plain copy `src`. False when
 * their structure differs: an instance cannot add or remove layers.
 */
function syncTree(dst, src, isRoot) {
  if (!sameKind(dst, src)) return false;
  var dk = ('children' in dst && dst.children) || [];
  var sk = ('children' in src && src.children) || [];
  if (dk.length !== sk.length) return false;
  syncProps(dst, src);
  for (var i = 0; i < dk.length; i++) {
    if (!syncTree(dk[i], sk[i], false)) return false;
  }
  syncGeometry(dst, src, isRoot);   // after the children, so hugging sizes are final
  return true;
}

function syncProps(dst, src) {
  syncModes(dst, src);
  for (var i = 0; i < SYNC_PROPS.length; i++) {
    var p = SYNC_PROPS[i];
    if (BINDABLE[p] && syncBinding(dst, src, p)) continue;   // linked: the value follows the variable
    copyProp(dst, src, p);
  }
}

function syncGeometry(dst, src, isRoot) {
  if (dst.type === 'GROUP') return;   // a group's box follows its children
  copyProp(dst, src, 'rotation');
  var bw = syncBinding(dst, src, 'width'), bh = syncBinding(dst, src, 'height');
  var dw = !bw && Math.abs(dst.width - src.width) > 0.01;
  var dh = !bh && Math.abs(dst.height - src.height) > 0.01;
  if (dw || dh) {
    if (dst.type === 'TEXT') {
      if (dst.textAutoResize === 'NONE') dst.resize(src.width, src.height);
      else if (dst.textAutoResize === 'HEIGHT' && dw) dst.resize(src.width, dst.height);
    } else if ('resize' in dst) {
      dst.resize(Math.max(0.01, src.width), Math.max(0.01, src.height));
    }
  }
  copyProp(dst, src, 'layoutSizingHorizontal');
  copyProp(dst, src, 'layoutSizingVertical');
  if (isRoot) return;   // the parent places the instance itself
  copyProp(dst, src, 'layoutPositioning');
  copyProp(dst, src, 'constraints');
  var p = dst.parent;
  if (!p || !('layoutMode' in p) || p.layoutMode === 'NONE' || dst.layoutPositioning === 'ABSOLUTE') {
    copyProp(dst, src, 'x');
    copyProp(dst, src, 'y');
  }
}

function syncModes(dst, src) {
  if (!B.collection || !('explicitVariableModes' in src) || !('explicitVariableModes' in dst)) return;
  var s = src.explicitVariableModes[B.collection.id];
  if (dst.explicitVariableModes[B.collection.id] === s) return;
  if (s) dst.setExplicitVariableModeForCollection(B.collection, s);
  else dst.clearExplicitVariableModeForCollection(B.collection);
}

function boundId(node, field) {
  var b = node.boundVariables && node.boundVariables[field];
  if (Array.isArray(b)) b = b[0];
  return (b && b.id) || null;
}

/** Copies one field's variable link; true when `src` is linked there. */
function syncBinding(dst, src, field) {
  var s = boundId(src, field);
  var v = s ? B.varById[s] : null;
  if (s && !v) return false;   // not one of ours: copy the value instead
  if (boundId(dst, field) !== s) dst.setBoundVariable(field, v);   // null unlinks
  return !!v;
}

function copyProp(dst, src, p) {
  if (!(p in src) || !(p in dst)) return;
  var v = src[p];
  if (v === figma.mixed || same(dst[p], v)) return;
  dst[p] = (v && typeof v === 'object') ? JSON.parse(JSON.stringify(v)) : v;
  if (p === 'fills' || p === 'strokes') {
    // Image crops still to be fitted follow the paints onto the instance
    B.cropFixups.forEach(function(fx) { if (fx.node === src) fx.node = dst; });
  }
}

function same(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < 1e-3;
  return valueSig(a) === valueSig(b);
}

/** JSON of a value, leaving out what a linked variable supplies (it differs by mode). */
function valueSig(v) {
  return JSON.stringify(v, function(k, x) {
    if (!x || typeof x !== 'object' || !x.boundVariables) return x;
    var y = Object.assign({}, x), bv = x.boundVariables;
    if (bv.color) delete y.color;
    if (bv.radius) delete y.radius;
    if (bv.spread) delete y.spread;
    if (bv.offsetX || bv.offsetY) delete y.offset;
    return y;
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// TREE WALK + ASSET / FONT COLLECTION
// ─────────────────────────────────────────────────────────────────────────────

function walk(nodes, ctx, fn) {
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i];
    if (!n || typeof n !== 'object') continue;
    var c = withTheme(ctx, n);
    fn(n, c);
    if (Array.isArray(n.children)) walk(n.children, c, fn);
  }
}

function forEachPaint(raw, ctx, fn) {
  if (raw == null) return;
  var list = Array.isArray(raw) ? raw : [raw];
  for (var i = 0; i < list.length; i++) {
    var p = resolve(list[i], ctx);
    if (p && typeof p === 'object') fn(p);
  }
}

function normUrl(url) {
  var u = String(url).trim();
  if (/^(https?:|data:)/i.test(u)) return u;
  return u.replace(/\\/g, '/').replace(/^(\.\/)+/, '');
}

function iconSpec(n, ctx) {
  var library = str(n.library != null ? n.library : n.iconFontFamily, ctx) || 'lucide';
  var name = str(n.icon != null ? n.icon : n.iconFontName, ctx);
  if (!name) return null;
  var weight = /material/i.test(library) ? num(n.weight, ctx, null) : null;
  return {
    key: library + '/' + name + (weight != null ? '@' + weight : ''),
    library: library,
    name: name,
    weight: weight,
  };
}

function collectAssets(tree, ctx, images, icons) {
  images = images || {};
  icons = icons || {};
  function addImage(p) {
    if (p.type === 'image') {
      var url = str(p.url, ctx);
      if (url) images[normUrl(url)] = true;
    }
  }
  walk(tree, ctx, function(n, c) {
    forEachPaint(n.fill, c, addImage);
    if (n.stroke && typeof n.stroke === 'object' && !Array.isArray(n.stroke) && n.stroke.type == null) {
      forEachPaint(n.stroke.fill, c, addImage);   // legacy stroke shape
    } else {
      forEachPaint(n.stroke, c, addImage);
    }
    if (n.type === 'image' && (n.url || n.src)) images[normUrl(n.url || n.src)] = true;
    if (n.type === 'icon' || n.type === 'icon_font') {
      var spec = iconSpec(n, c);
      if (spec) icons[spec.key] = spec;
    }
  });
  return {
    images: Object.keys(images),
    icons: Object.keys(icons).map(function(k) { return icons[k]; }),
  };
}

function collectFontRequests(tree, ctx, reqs) {
  reqs = reqs || {};
  walk(tree, ctx, function(n, c) {
    if (n.type === 'text' || n.type === 'note' || n.type === 'prompt' || n.type === 'context') {
      var r = fontRequest(n, c);
      reqs[r.key] = r;
    }
  });
  reqs['Inter|400|0'] = { key: 'Inter|400|0', family: 'Inter', weight: 400, italic: false };
  return Object.keys(reqs).map(function(k) { return reqs[k]; });
}

// ─────────────────────────────────────────────────────────────────────────────
// FONTS
// Figma's style names vary per family ("Semi Bold" vs "SemiBold", "Heavy"…),
// so we match by parsed weight + italic against what is actually available.
// ─────────────────────────────────────────────────────────────────────────────

function fontRequest(n, ctx) {
  var family = str(n.fontFamily, ctx) || 'Inter';
  var weight = parseWeight(str(n.fontWeight, ctx));
  var italic = /italic|oblique/i.test(str(n.fontStyle, ctx) || '');
  return { key: family + '|' + weight + '|' + (italic ? 1 : 0), family: family, weight: weight, italic: italic };
}

function parseWeight(w) {
  if (w == null) return 400;
  var s = String(w).toLowerCase().replace(/[\s_-]/g, '');
  if (/^\d+$/.test(s)) return Math.max(1, Math.min(1000, parseInt(s, 10)));
  var names = {
    thin: 100, hairline: 100, extralight: 200, ultralight: 200, light: 300,
    normal: 400, regular: 400, book: 400, medium: 500, semibold: 600, demibold: 600,
    bold: 700, extrabold: 800, ultrabold: 800, black: 900, heavy: 900,
  };
  return names[s] || 400;
}

function parseStyle(style) {
  var s = String(style).toLowerCase().replace(/[\s_-]/g, '');
  var italic = /italic|oblique/.test(s);
  var weight = 400;
  if      (/thin|hairline/.test(s))           weight = 100;
  else if (/extralight|ultralight/.test(s))   weight = 200;
  else if (/light/.test(s))                   weight = 300;
  else if (/medium/.test(s))                  weight = 500;
  else if (/semibold|demibold/.test(s))       weight = 600;
  else if (/extrabold|ultrabold/.test(s))     weight = 800;
  else if (/extrablack|ultrablack/.test(s))   weight = 950;
  else if (/black|heavy/.test(s))             weight = 900;
  else if (/bold/.test(s))                    weight = 700;
  var odd = /condensed|expanded|narrow|wide|compressed|display|text$|caption/.test(s);
  return { weight: weight, italic: italic, odd: odd };
}

function bestStyle(styles, weight, italic) {
  var best = null, bestScore = Infinity;
  for (var i = 0; i < styles.length; i++) {
    var p = parseStyle(styles[i]);
    var score = Math.abs(p.weight - weight)
              + (p.italic !== italic ? 1000 : 0)
              + (p.odd ? 500 : 0)
              + (p.weight < weight ? 0.5 : 0);   // on a tie prefer the heavier style
    if (score < bestScore) { best = styles[i]; bestScore = score; }
  }
  return best;
}

async function prepareFonts(requests) {
  var families = new Map();   // lower-case family → { family, styles[] }
  try {
    var available = await figma.listAvailableFontsAsync();
    for (var i = 0; i < available.length; i++) {
      var fn = available[i].fontName;
      var k = fn.family.toLowerCase();
      if (!families.has(k)) families.set(k, { family: fn.family, styles: [] });
      families.get(k).styles.push(fn.style);
    }
  } catch (e) {
    warn('Could not list fonts', String(e));
  }

  var picks = {};     // request key → FontName
  var toLoad = {};    // "family|style" → FontName
  requests.forEach(function(r) {
    var fam = families.get(r.family.toLowerCase());
    if (!fam) {
      warn('Font not available in Figma, using Inter instead', r.family);
      fam = families.get('inter') || { family: 'Inter', styles: ['Regular'] };
    }
    var style = bestStyle(fam.styles, r.weight, r.italic) || 'Regular';
    var fontName = { family: fam.family, style: style };
    picks[r.key] = fontName;
    toLoad[fam.family + '|' + style] = fontName;
  });

  var failed = {};
  await Promise.all(Object.keys(toLoad).map(function(k) {
    return figma.loadFontAsync(toLoad[k]).catch(function() {
      failed[k] = true;
      warn('Font failed to load, using Inter Regular', toLoad[k].family + ' ' + toLoad[k].style);
    });
  }));
  var fallback = { family: 'Inter', style: 'Regular' };
  await figma.loadFontAsync(fallback).catch(function() {});

  return function pick(req) {
    var f = picks[req.key];
    if (!f || failed[f.family + '|' + f.style]) return fallback;
    return f;
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// COLOURS & PAINTS
// ─────────────────────────────────────────────────────────────────────────────

function parseColor(raw) {
  if (typeof raw !== 'string') return null;
  var s = raw.trim();
  if (s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
  if (s.charAt(0) === '#') {
    var h = s.slice(1);
    if (h.length === 3 || h.length === 4) h = h.split('').map(function(c) { return c + c; }).join('');
    if ((h.length === 6 || h.length === 8) && /^[0-9a-f]+$/i.test(h)) {
      return {
        r: parseInt(h.slice(0, 2), 16) / 255,
        g: parseInt(h.slice(2, 4), 16) / 255,
        b: parseInt(h.slice(4, 6), 16) / 255,
        a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1,
      };
    }
    return null;
  }
  var m = /^rgba?\(([^)]+)\)$/i.exec(s);
  if (m) {
    var p = m[1].split(/[\s,\/]+/).filter(Boolean).map(parseFloat);
    if (p.length >= 3) {
      return { r: p[0] / 255, g: p[1] / 255, b: p[2] / 255, a: p.length > 3 ? p[3] : 1 };
    }
  }
  return null;
}

function clamp01(v) { return Math.max(0, Math.min(1, v)); }

function solid(c) {
  return { type: 'SOLID', color: { r: c.r, g: c.g, b: c.b }, opacity: clamp01(c.a) };
}

var BLEND_MODES = {
  normal: 'NORMAL', darken: 'DARKEN', multiply: 'MULTIPLY', linearBurn: 'LINEAR_BURN',
  colorBurn: 'COLOR_BURN', light: 'LIGHTEN', lighten: 'LIGHTEN', screen: 'SCREEN',
  linearDodge: 'LINEAR_DODGE', colorDodge: 'COLOR_DODGE', overlay: 'OVERLAY',
  softLight: 'SOFT_LIGHT', hardLight: 'HARD_LIGHT', difference: 'DIFFERENCE',
  exclusion: 'EXCLUSION', hue: 'HUE', saturation: 'SATURATION', color: 'COLOR',
  luminosity: 'LUMINOSITY',
};

/**
 * Pencil fill(s) → Figma Paint[].
 * `target` ({ node, prop }) lets image crops be fixed up once sizes are final.
 */
function parsePaints(raw, ctx, target) {
  if (raw == null) return [];
  var list = Array.isArray(raw) ? raw : [raw];
  var out = [];
  for (var i = 0; i < list.length; i++) {
    var p = parsePaint(list[i], ctx, target, out.length);
    if (p) out.push(p);
  }
  return out;
}

function parsePaint(f, ctx, target, index) {
  var v = resolve(f, ctx);
  if (v == null || v === '') return null;

  if (typeof v === 'string') {
    var c = parseColor(v);
    if (!c) { warn('Unrecognised colour', v); return null; }
    return bindPaint(solid(c), varFor(f, ctx, 'COLOR'));
  }
  if (typeof v !== 'object') return null;
  if (bool(v.enabled, ctx, true) === false) return null;

  var type = v.type || (v.color != null ? 'color' : null);
  var paint = null;
  if (type === 'color') {
    var cc = parseColor(resolve(v.color, ctx));
    paint = cc ? bindPaint(solid(cc), varFor(v.color, ctx, 'COLOR')) : null;
  } else if (type === 'gradient') {
    paint = gradientPaint(v, ctx);
  } else if (type === 'image') {
    paint = imagePaint(v, ctx, target, index);
  } else if (type === 'mesh_gradient') {
    warn('Mesh gradients are approximated with their first colour');
    var first = parseColor(resolve((v.colors || [])[0], ctx));
    paint = first ? solid(first) : null;
  } else if (type === 'shader') {
    warn('Shader fills are not supported in Figma and were skipped', v.url);
  } else {
    warn('Unsupported fill type', type);
  }
  if (!paint) return null;

  var op = num(v.opacity, ctx, null);
  if (op != null && type !== 'color') paint.opacity = clamp01(op) * (paint.opacity != null ? paint.opacity : 1);
  var bm = BLEND_MODES[resolve(v.blendMode, ctx)];
  if (bm && bm !== 'NORMAL') paint.blendMode = bm;
  return paint;
}

// ── Gradients ─────────────────────────────────────────────────────────────
// Pencil: centre + size normalised to the bbox, rotation in degrees CCW with
// 0° pointing up (CSS angle = -rotation). Linear: size.height = length.
// Figma's gradientTransform maps the node's unit box INTO gradient space
// (where a linear gradient runs (0,.5)→(1,.5)), so we build the forward
// mapping and invert it.

function gradientPaint(g, ctx) {
  var kind = str(g.gradientType, ctx) || 'linear';
  var raw = Array.isArray(g.colors) ? g.colors : [];
  var stops = raw.map(function(s) {
    return {
      pos: num(s.position, ctx, 0),
      c: parseColor(resolve(s.color, ctx)) || { r: 0, g: 0, b: 0, a: 1 },
      v: varFor(s.color, ctx, 'COLOR'),
    };
  });
  if (!stops.length) return null;
  if (stops.some(function(s) { return s.pos > 1; })) stops.forEach(function(s) { s.pos /= 100; });
  stops.sort(function(a, b) { return a.pos - b.pos; });
  if (stops.length === 1) stops.push({ pos: 1, c: stops[0].c, v: stops[0].v });
  var gradientStops = stops.map(function(s) {
    var stop = { position: clamp01(s.pos), color: { r: s.c.r, g: s.c.g, b: s.c.b, a: clamp01(s.c.a) } };
    if (s.v) stop.boundVariables = { color: figma.variables.createVariableAlias(s.v) };
    return stop;
  });

  var center = {
    x: num(g.center && g.center.x, ctx, 0.5),
    y: num(g.center && g.center.y, ctx, 0.5),
  };
  var size = {
    w: num(g.size && g.size.width, ctx, 1),
    h: num(g.size && g.size.height, ctx, 1),
  };
  var rot = num(g.rotation, ctx, 0) * Math.PI / 180;

  if (kind === 'linear') {
    return { type: 'GRADIENT_LINEAR', gradientTransform: linearTransform(center, size.h, rot), gradientStops: gradientStops };
  }
  if (kind === 'radial' || kind === 'angular') {
    return {
      type: kind === 'radial' ? 'GRADIENT_RADIAL' : 'GRADIENT_ANGULAR',
      gradientTransform: ellipseTransform(center, size, rot),
      gradientStops: gradientStops,
    };
  }
  warn('Unsupported gradient type', kind);
  return null;
}

function linearTransform(c, length, rot) {
  var len = Math.abs(length) > 1e-6 ? length : 1e-6;
  var dx = -Math.sin(rot), dy = -Math.cos(rot);   // 0° = up, 90° = left
  var sx = c.x - dx * len / 2, sy = c.y - dy * len / 2;
  var ux = dx * len, uy = dy * len;               // start → end
  var vx = -uy, vy = ux;                          // perpendicular
  return invertAffine([
    [ux, vx, sx - 0.5 * vx],
    [uy, vy, sy - 0.5 * vy],
  ]);
}

function ellipseTransform(c, size, rot) {
  var rw = (Math.abs(size.w) > 1e-6 ? size.w : 1e-6) / 2;
  var rh = (Math.abs(size.h) > 1e-6 ? size.h : 1e-6) / 2;
  var cos = Math.cos(rot), sin = Math.sin(rot);
  // Ellipse axes, rotated CCW in y-down space
  var ax = { x: rw * cos, y: -rw * sin };
  var ay = { x: rh * sin, y: rh * cos };
  return invertAffine([
    [2 * ax.x, 2 * ay.x, c.x - ax.x - ay.x],
    [2 * ax.y, 2 * ay.y, c.y - ax.y - ay.y],
  ]);
}

function invertAffine(m) {
  var a = m[0][0], b = m[0][1], c = m[0][2];
  var d = m[1][0], e = m[1][1], f = m[1][2];
  var det = a * e - b * d;
  if (Math.abs(det) < 1e-12) return [[1, 0, 0], [0, 1, 0]];
  return [
    [ e / det, -b / det, (b * f - c * e) / det],
    [-d / det,  a / det, (c * d - a * f) / det],
  ];
}

// ── Image fills ───────────────────────────────────────────────────────────
// mode: cover → FILL, contain → FIT, stretch → CROP (identity).
// `transform` [a,b,c,d,tx,ty] maps the image's 0..1 space into the crop box;
// Figma's imageTransform is the visible part of the image, i.e. the inverse.

function imagePaint(f, ctx, target, index) {
  var url = str(f.url, ctx);
  if (!url) return null;
  var key = normUrl(url);
  var img = B && B.images[key];
  if (!img) {
    warn('Image missing — select the folder that contains the .pen file (grey placeholder used)', key);
    return { type: 'SOLID', color: { r: 0.85, g: 0.85, b: 0.85 }, opacity: 1 };
  }
  var mode = str(f.mode, ctx) || 'cover';
  var t = f.transform;
  var paint = { type: 'IMAGE', imageHash: img.hash, scaleMode: 'FILL' };

  if (!Array.isArray(t) || t.length !== 6) {
    if (mode === 'contain' || mode === 'fit') paint.scaleMode = 'FIT';
    else if (mode === 'tile') paint.scaleMode = 'TILE';
    else if (mode === 'stretch' || mode === 'crop') {
      paint.scaleMode = 'CROP';
      paint.imageTransform = [[1, 0, 0], [0, 1, 0]];
    }
    return paint;
  }

  var crop = invertAffine([[+t[0], +t[2], +t[4]], [+t[1], +t[3], +t[5]]]);
  paint.scaleMode = 'CROP';
  paint.imageTransform = crop;
  // cover keeps the crop's aspect ratio: trim it to the node's aspect later
  if (mode === 'cover' && target && t[1] === 0 && t[2] === 0 && img.width && img.height) {
    B.cropFixups.push({ node: target.node, prop: target.prop, index: index, crop: crop, img: img });
  }
  return paint;
}

function applyCropFixups() {
  var list = B.cropFixups;
  B.cropFixups = [];
  list.forEach(function(fx) {
    try {
      var node = fx.node;
      if (node.removed || !node.width || !node.height) return;
      var sx = fx.crop[0][0], ox = fx.crop[0][2];
      var sy = fx.crop[1][1], oy = fx.crop[1][2];
      var cropAspect = (sx * fx.img.width) / (sy * fx.img.height);
      var nodeAspect = node.width / node.height;
      if (!isFinite(cropAspect) || cropAspect <= 0) return;
      if (cropAspect > nodeAspect) {
        var k = nodeAspect / cropAspect;
        ox += sx * (1 - k) / 2;
        sx *= k;
      } else {
        var k2 = cropAspect / nodeAspect;
        oy += sy * (1 - k2) / 2;
        sy *= k2;
      }
      var paints = JSON.parse(JSON.stringify(node[fx.prop]));
      if (!paints[fx.index] || paints[fx.index].type !== 'IMAGE') return;
      paints[fx.index].imageTransform = [[sx, 0, ox], [0, sy, oy]];
      node[fx.prop] = paints;
    } catch (e) {
      warn('Image crop could not be applied', String(e));
    }
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// STROKES
// stroke: Fills · strokeWidth: number | { top, right, bottom, left }
// strokeAlignment: inner | center (default) | outer
// Pencil draws nothing when strokeWidth is missing.
// ─────────────────────────────────────────────────────────────────────────────

function applyStroke(node, n, ctx) {
  var raw = n.stroke;
  if (raw == null) return;
  var width = n.strokeWidth;
  var align = n.strokeAlignment;
  // Older exporter shape: { fill, thickness, align }
  if (typeof raw === 'object' && !Array.isArray(raw) && raw.type == null &&
      ('fill' in raw || 'thickness' in raw || 'align' in raw)) {
    width = raw.thickness != null ? raw.thickness : (width != null ? width : 1);
    align = raw.align || align;
    raw = raw.fill;
  }
  var w = resolve(width, ctx);
  if (w == null) return;
  var paints = parsePaints(raw, ctx, { node: node, prop: 'strokes' });
  if (!paints.length) return;
  assignPaints(node, 'strokes', paints);

  if (typeof w === 'object') {
    var t = num(w.top, ctx, 0), r = num(w.right, ctx, 0), b = num(w.bottom, ctx, 0), l = num(w.left, ctx, 0);
    if ('strokeTopWeight' in node) {
      node.strokeTopWeight = t;
      node.strokeRightWeight = r;
      node.strokeBottomWeight = b;
      node.strokeLeftWeight = l;
      bindField(node, 'strokeTopWeight', w.top, ctx);
      bindField(node, 'strokeRightWeight', w.right, ctx);
      bindField(node, 'strokeBottomWeight', w.bottom, ctx);
      bindField(node, 'strokeLeftWeight', w.left, ctx);
    } else {
      node.strokeWeight = Math.max(t, r, b, l);
    }
  } else {
    node.strokeWeight = Math.max(0, num(w, ctx, 1));
    bindField(node, 'strokeWeight', width, ctx);
  }

  var a = str(align, ctx);
  try {
    node.strokeAlign = (a === 'inner' || a === 'inside') ? 'INSIDE'
                     : (a === 'outer' || a === 'outside') ? 'OUTSIDE' : 'CENTER';
  } catch (_) {}
  var cap = str(n.strokeLinecap, ctx);
  if (cap) try { node.strokeCap = cap === 'round' ? 'ROUND' : cap === 'square' ? 'SQUARE' : 'NONE'; } catch (_) {}
  var join = str(n.strokeLinejoin, ctx);
  if (join) try { node.strokeJoin = join === 'round' ? 'ROUND' : join === 'bevel' ? 'BEVEL' : 'MITER'; } catch (_) {}
}

// ─────────────────────────────────────────────────────────────────────────────
// EFFECTS (shadow / blur / background blur)
// ─────────────────────────────────────────────────────────────────────────────

function applyEffects(node, eff, ctx) {
  if (eff == null) return;
  var list = Array.isArray(eff) ? eff : [eff];
  var out = [];
  list.forEach(function(e) {
    if (!e || typeof e !== 'object' || bool(e.enabled, ctx, true) === false) return;
    var type = str(e.type, ctx);
    if (type === 'shadow') {
      var c = parseColor(resolve(e.color, ctx)) || { r: 0, g: 0, b: 0, a: 1 };
      var sh = {
        type: str(e.shadowType, ctx) === 'inner' ? 'INNER_SHADOW' : 'DROP_SHADOW',
        color: { r: c.r, g: c.g, b: c.b, a: clamp01(c.a) },
        offset: { x: num(e.offset && e.offset.x, ctx, 0), y: num(e.offset && e.offset.y, ctx, 0) },
        radius: Math.max(0, num(e.blur, ctx, 0)),
        spread: num(e.spread, ctx, 0),
        visible: true,
        blendMode: BLEND_MODES[str(e.blendMode, ctx)] || 'NORMAL',
      };
      sh = bindEffect(sh, 'color', e.color, ctx, 'COLOR');
      sh = bindEffect(sh, 'radius', e.blur, ctx, 'FLOAT');
      sh = bindEffect(sh, 'spread', e.spread, ctx, 'FLOAT');
      if (e.offset) {
        sh = bindEffect(sh, 'offsetX', e.offset.x, ctx, 'FLOAT');
        sh = bindEffect(sh, 'offsetY', e.offset.y, ctx, 'FLOAT');
      }
      out.push(sh);
    } else if (type === 'blur' || type === 'background_blur') {
      out.push(bindEffect({
        type: type === 'blur' ? 'LAYER_BLUR' : 'BACKGROUND_BLUR',
        radius: Math.max(0, num(e.radius, ctx, 0)),
        visible: true,
      }, 'radius', e.radius, ctx, 'FLOAT'));
    } else {
      warn('Unsupported effect skipped', type);
    }
  });
  if (!out.length) return;
  try {
    node.effects = out;
  } catch (_) {
    // Newer Figma versions want an explicit blurType on blur effects
    node.effects = out.map(function(e) {
      return /BLUR/.test(e.type) ? Object.assign({ blurType: 'NORMAL' }, e) : e;
    });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// CORNER RADIUS & PADDING
// ─────────────────────────────────────────────────────────────────────────────

var CORNERS = ['topLeftRadius', 'topRightRadius', 'bottomRightRadius', 'bottomLeftRadius'];

function applyCornerRadius(node, cr, ctx) {
  if (cr == null) return;
  if (Array.isArray(cr)) {
    for (var i = 0; i < 4; i++) {
      node[CORNERS[i]] = Math.max(0, num(cr[i], ctx, 0));
      bindField(node, CORNERS[i], cr[i], ctx);
    }
    return;
  }
  var r = num(cr, ctx, null);
  if (r != null) {
    node.cornerRadius = Math.max(0, r);
    CORNERS.forEach(function(f) { bindField(node, f, cr, ctx); });
  }
}

/** Padding per side, still raw (numbers or "$variables"). */
function rawPadding(p) {
  if (Array.isArray(p)) {
    if (p.length === 2) return { top: p[0], right: p[1], bottom: p[0], left: p[1] };
    if (p.length === 3) return { top: p[0], right: p[1], bottom: p[2], left: p[1] };
    if (p.length >= 4)  return { top: p[0], right: p[1], bottom: p[2], left: p[3] };
    if (p.length === 1) return { top: p[0], right: p[0], bottom: p[0], left: p[0] };
  }
  return { top: p, right: p, bottom: p, left: p };
}

function parsePadding(padding, ctx) {
  var r = rawPadding(padding);
  return { top: num(r.top, ctx, 0), right: num(r.right, ctx, 0), bottom: num(r.bottom, ctx, 0), left: num(r.left, ctx, 0) };
}

// ─────────────────────────────────────────────────────────────────────────────
// SIZING
// number · fill_container[(fallback)] · fit_content[(fallback)]
// fill_container needs a layout parent, fit_content needs a layout on the
// node itself; otherwise the fallback in parentheses is used.
// ─────────────────────────────────────────────────────────────────────────────

function sizeSpec(v, ctx) {
  var r = resolve(v, ctx);
  if (typeof r === 'number' && isFinite(r)) return { kind: 'fixed', value: r };
  if (typeof r === 'string') {
    var m = /^\s*(fill_container|fit_content)\s*(?:\(\s*([-+\d.eE]+)\s*\))?\s*$/.exec(r);
    if (m) return { kind: m[1] === 'fill_container' ? 'fill' : 'fit', value: m[2] != null ? parseFloat(m[2]) : null };
    if (r.trim() !== '' && isFinite(Number(r))) return { kind: 'fixed', value: Number(r) };
  }
  return { kind: 'auto', value: null };
}

/** The size to create a node with (null = unknown yet). */
function initialSize(spec, parentContent, inLayout) {
  if (spec.kind === 'fixed') return spec.value;
  if (spec.kind === 'fill') {
    if (inLayout) return parentContent != null ? parentContent : spec.value;
    return spec.value != null ? spec.value : parentContent;
  }
  return spec.value;
}

function safeSize(v, fallback) {
  var s = (typeof v === 'number' && isFinite(v)) ? v : fallback;
  return Math.max(0.01, s);
}

function isAbsolute(n, ctx) {
  return str(n.layoutPosition, ctx) === 'absolute';
}

function inLayoutOf(parent, n, ctx) {
  return !!parent && parent.layout !== 'NONE' && !isAbsolute(n, ctx);
}

function setPosition(node, x, y) {
  var off = B.groupOffsets[node.id];
  node.x = x + (off ? off.x : 0);
  node.y = y + (off ? off.y : 0);
}

// ─────────────────────────────────────────────────────────────────────────────
// NODE DISPATCH
// parent = { layout: 'NONE' | 'HORIZONTAL' | 'VERTICAL', contentW, contentH }
// ─────────────────────────────────────────────────────────────────────────────

function createNode(n, ctx, parent) {
  if (!n || typeof n !== 'object') return null;
  var c = withTheme(ctx, n);
  // A node with its own theme gets that Figma mode; with no such mode, plain values
  var mode = null;
  if (B.vars && n.theme && typeof n.theme === 'object') {
    mode = modeFor(c.theme);
    if (!mode) c.noBind = true;
  }
  var node = null, linked = false;
  try {
    if (B.components && (n.type === 'ref' || n.reusable === true)) {
      node = createInstanceNode(n, c, parent);
      linked = true;
    } else switch (n.type) {
      case 'frame':     node = createFrame(n, c, parent, true);  break;
      case 'group':     node = createGroup(n, c);                break;
      case 'rectangle': node = createRect(n, c, parent);         break;
      case 'image':     node = createImageNode(n, c, parent);    break;
      case 'ellipse':   node = createEllipse(n, c, parent);      break;
      case 'polygon':   node = createPolygon(n, c, parent);      break;
      case 'path':      node = createPath(n, c, parent);         break;
      case 'text':      node = createText(n, c, parent);         break;
      case 'icon':
      case 'icon_font': node = createIcon(n, c, parent);         break;
      case 'note':
      case 'prompt':
      case 'context':   node = createNote(n, c, parent);         break;
      case 'browser':
      case 'script':    node = createPlaceholder(n, c, parent);  break;
      default:
        if (Array.isArray(n.children)) node = createFrame(n, c, parent, false);
        else warn('Unsupported node type skipped', n.type);
    }
    if (!node) return null;
    if (!linked) applyCommon(node, n, c);   // an instance (or its plain copy) has it already
    if (mode) try { node.setExplicitVariableModeForCollection(B.collection, mode); } catch (_) {}
    B.layers++;
    return node;
  } catch (e) {
    B.failed++;
    console.error('Could not create ' + n.type + ' "' + (n.name || n.id) + '": ' + (e && e.message ? e.message : e));
    if (node && !node.removed) try { node.remove(); } catch (_) {}
    return null;
  }
}

function applyCommon(node, n, ctx) {
  if (bool(n.enabled, ctx, true) === false) node.visible = false;
  bindField(node, 'visible', n.enabled, ctx);
  var op = num(n.opacity, ctx, null);
  if (op != null) {
    node.opacity = clamp01(op);
    bindField(node, 'opacity', n.opacity, ctx);
  }
  var rot = num(n.rotation, ctx, 0);
  if (rot) try { node.rotation = rot; } catch (_) {}
  if (bool(n.flipX, ctx, false) || bool(n.flipY, ctx, false)) warn('flipX / flipY is not applied', n.name || n.id);
}

/** Appends children, positions them and applies FILL once all are in place. */
function appendChildren(frame, n, ctx, mode, contentW, contentH) {
  var childParent = { layout: mode, contentW: contentW, contentH: contentH };
  var placed = [];
  var kids = Array.isArray(n.children) ? n.children : [];
  for (var i = 0; i < kids.length; i++) {
    var child = kids[i];
    var cn = createNode(child, ctx, childParent);
    if (!cn) continue;
    frame.appendChild(cn);
    var eff = effective(child, ctx);   // an instance: its own values over its component's
    var abs = isAbsolute(eff, ctx);
    if (mode !== 'NONE' && abs) {
      try { cn.layoutPositioning = 'ABSOLUTE'; } catch (_) {}
    }
    if (mode === 'NONE' || abs) {
      setPosition(cn, num(eff.x, ctx, 0), num(eff.y, ctx, 0));
      // fill_container outside a layout: keep stretching with the parent
      var ws = sizeSpec(eff.width, ctx), hs = sizeSpec(eff.height, ctx);
      if (ws.kind === 'fill' || hs.kind === 'fill') {
        try {
          cn.constraints = {
            horizontal: ws.kind === 'fill' ? 'STRETCH' : 'MIN',
            vertical:   hs.kind === 'fill' ? 'STRETCH' : 'MIN',
          };
        } catch (_) {}
      }
    } else {
      placed.push([cn, eff]);
    }
  }
  // FILL is set after every sibling exists so hugging parents measure correctly
  for (var j = 0; j < placed.length; j++) applyFillSizing(placed[j][0], placed[j][1], ctx);
}

function applyFillSizing(node, n, ctx) {
  var ws = sizeSpec(n.width, ctx), hs = sizeSpec(n.height, ctx);
  if (n.type === 'text') {
    var growth = str(n.textGrowth, ctx) || 'auto';
    if (growth === 'auto') return;
    if (ws.kind === 'fill') try { node.layoutSizingHorizontal = 'FILL'; } catch (_) {}
    if (growth === 'fixed-width-height' && hs.kind === 'fill') try { node.layoutSizingVertical = 'FILL'; } catch (_) {}
    return;
  }
  if (ws.kind === 'fill') try { node.layoutSizingHorizontal = 'FILL'; } catch (_) {}
  if (hs.kind === 'fill') try { node.layoutSizingVertical = 'FILL'; } catch (_) {}
}

// ─────────────────────────────────────────────────────────────────────────────
// FRAME
// Defaults: layout horizontal, width/height fit_content, clip false.
// ─────────────────────────────────────────────────────────────────────────────

function createFrame(n, ctx, parent, isFrame) {
  var frame = figma.createFrame();
  frame.name = n.name || (isFrame ? 'Frame' : (n.type || 'Frame'));
  frame.fills = [];

  var layout = str(n.layout, ctx);
  var mode = layout === 'vertical'   ? 'VERTICAL'
           : layout === 'horizontal' ? 'HORIZONTAL'
           : layout === 'none'       ? 'NONE'
           : isFrame                 ? 'HORIZONTAL' : 'NONE';
  frame.layoutMode = mode;
  frame.clipsContent = bool(n.clip, ctx, false);

  var hasKids = Array.isArray(n.children) && n.children.length > 0;
  var inLayout = inLayoutOf(parent, n, ctx);
  var ws = sizeSpec(n.width, ctx), hs = sizeSpec(n.height, ctx);
  if (ws.kind === 'auto') ws = { kind: 'fit', value: null };
  if (hs.kind === 'auto') hs = { kind: 'fit', value: null };
  var w0 = initialSize(ws, parent ? parent.contentW : null, inLayout);
  var h0 = initialSize(hs, parent ? parent.contentH : null, inLayout);
  frame.resize(safeSize(w0, 1), safeSize(h0, 1));
  if (ws.kind === 'fixed') bindField(frame, 'width', n.width, ctx);
  if (hs.kind === 'fixed') bindField(frame, 'height', n.height, ctx);

  var pad = parsePadding(n.padding, ctx);
  if (mode !== 'NONE') {
    frame.itemSpacing = num(n.gap, ctx, 0);
    frame.paddingTop    = pad.top;
    frame.paddingRight  = pad.right;
    frame.paddingBottom = pad.bottom;
    frame.paddingLeft   = pad.left;
    bindField(frame, 'itemSpacing', n.gap, ctx);
    var rp = rawPadding(n.padding);
    bindField(frame, 'paddingTop', rp.top, ctx);
    bindField(frame, 'paddingRight', rp.right, ctx);
    bindField(frame, 'paddingBottom', rp.bottom, ctx);
    bindField(frame, 'paddingLeft', rp.left, ctx);
    var align = str(n.alignItems, ctx);
    frame.counterAxisAlignItems = align === 'center' ? 'CENTER' : align === 'end' ? 'MAX' : 'MIN';
    var justify = str(n.justifyContent, ctx);
    if (justify === 'space_around') warn('space_around is approximated with space between', n.name || n.id);
    frame.primaryAxisAlignItems =
      justify === 'center' ? 'CENTER' :
      justify === 'end' ? 'MAX' :
      (justify === 'space_between' || justify === 'space_around') ? 'SPACE_BETWEEN' : 'MIN';
    if (n.layoutIncludeStroke) try { frame.strokesIncludedInLayout = true; } catch (_) {}

    // fit_content hugs; a fallback in parens is only used when there are no children
    frame.layoutSizingHorizontal = (ws.kind === 'fit' && (hasKids || ws.value == null)) ? 'HUG' : 'FIXED';
    frame.layoutSizingVertical   = (hs.kind === 'fit' && (hasKids || hs.value == null)) ? 'HUG' : 'FIXED';
  }

  assignPaints(frame, 'fills', parsePaints(n.fill, ctx, { node: frame, prop: 'fills' }));
  applyCornerRadius(frame, n.cornerRadius, ctx);
  applyStroke(frame, n, ctx);
  applyEffects(frame, n.effect, ctx);

  // Content box handed to children (seeds fill_container + text wrapping)
  function content(spec, size, a, b) {
    if (size == null || (spec.kind === 'fit' && mode !== 'NONE')) return null;
    return Math.max(0, size - (mode !== 'NONE' ? a + b : 0));
  }
  appendChildren(frame, n, ctx, mode,
    content(ws, w0, pad.left, pad.right),
    content(hs, h0, pad.top, pad.bottom));

  // Non-layout frames can't hug in Figma: size them to their children
  if (mode === 'NONE' && hasKids && ((ws.kind === 'fit' && ws.value == null) || (hs.kind === 'fit' && hs.value == null))) {
    var maxX = 0, maxY = 0;
    frame.children.forEach(function(ch) {
      if (!ch.visible) return;
      maxX = Math.max(maxX, ch.x + ch.width);
      maxY = Math.max(maxY, ch.y + ch.height);
    });
    frame.resizeWithoutConstraints(
      ws.kind === 'fit' && ws.value == null ? safeSize(maxX, 1) : frame.width,
      hs.kind === 'fit' && hs.value == null ? safeSize(maxY, 1) : frame.height);
  }
  return frame;
}

// ─────────────────────────────────────────────────────────────────────────────
// GROUP (children keep their x/y; the group's box is their bounds)
// ─────────────────────────────────────────────────────────────────────────────

function createGroup(n, ctx) {
  var holder = figma.createFrame();
  holder.fills = [];
  holder.clipsContent = false;
  var kids = [];
  var list = Array.isArray(n.children) ? n.children : [];
  for (var i = 0; i < list.length; i++) {
    var cn = createNode(list[i], ctx, { layout: 'NONE', contentW: null, contentH: null });
    if (!cn) continue;
    holder.appendChild(cn);
    setPosition(cn, num(list[i].x, ctx, 0), num(list[i].y, ctx, 0));
    kids.push(cn);
  }
  if (!kids.length) {
    holder.remove();
    return null;
  }
  var group = figma.group(kids, holder);
  group.name = n.name || 'Group';
  // The group's origin is its children's top-left; remember the offset so
  // positioning it at the Pencil x/y keeps the children where they were.
  B.groupOffsets[group.id] = { x: group.x, y: group.y };
  figma.currentPage.appendChild(group);
  holder.remove();
  applyEffects(group, n.effect, ctx);
  return group;
}

// ─────────────────────────────────────────────────────────────────────────────
// SHAPES
// ─────────────────────────────────────────────────────────────────────────────

function sizeShape(node, n, ctx, parent, defaultSize) {
  var inLayout = inLayoutOf(parent, n, ctx);
  var ws = sizeSpec(n.width, ctx), hs = sizeSpec(n.height, ctx);
  var w = initialSize(ws, parent ? parent.contentW : null, inLayout);
  var h = initialSize(hs, parent ? parent.contentH : null, inLayout);
  node.resize(safeSize(w, defaultSize), safeSize(h, defaultSize));
  if (ws.kind === 'fixed') bindField(node, 'width', n.width, ctx);
  if (hs.kind === 'fixed') bindField(node, 'height', n.height, ctx);
}

function paintShape(node, n, ctx) {
  assignPaints(node, 'fills', parsePaints(n.fill, ctx, { node: node, prop: 'fills' }));
  applyStroke(node, n, ctx);
  applyEffects(node, n.effect, ctx);
}

function createRect(n, ctx, parent) {
  var rect = figma.createRectangle();
  rect.name = n.name || 'Rectangle';
  sizeShape(rect, n, ctx, parent, 1);
  paintShape(rect, n, ctx);
  applyCornerRadius(rect, n.cornerRadius, ctx);
  return rect;
}

/** Legacy `type: "image"` node → rectangle with an image fill. */
function createImageNode(n, ctx, parent) {
  var rect = figma.createRectangle();
  rect.name = n.name || 'Image';
  sizeShape(rect, n, ctx, parent, 100);
  var fill = { type: 'image', url: n.url || n.src || '', mode: n.mode, transform: n.transform };
  rect.fills = parsePaints(fill, ctx, { node: rect, prop: 'fills' });
  applyCornerRadius(rect, n.cornerRadius, ctx);
  applyStroke(rect, n, ctx);
  applyEffects(rect, n.effect, ctx);
  return rect;
}

function createEllipse(n, ctx, parent) {
  var ellipse = figma.createEllipse();
  ellipse.name = n.name || 'Ellipse';
  sizeShape(ellipse, n, ctx, parent, 1);
  paintShape(ellipse, n, ctx);
  // Arcs / rings: Pencil angles are CCW from 3 o'clock, Figma's run clockwise
  var inner = clamp01(num(n.innerRadius, ctx, 0));
  var start = num(n.startAngle, ctx, 0);
  var sweep = Math.max(-360, Math.min(360, num(n.sweepAngle, ctx, 360)));
  if (inner > 0 || Math.abs(sweep) < 360) {
    var lo = Math.min(start, start + sweep), hi = Math.max(start, start + sweep);
    ellipse.arcData = {
      startingAngle: -hi * Math.PI / 180,
      endingAngle: -lo * Math.PI / 180,
      innerRadius: inner,
    };
  }
  return ellipse;
}

function createPolygon(n, ctx, parent) {
  var poly = figma.createPolygon();
  poly.name = n.name || 'Polygon';
  sizeShape(poly, n, ctx, parent, 1);
  poly.pointCount = Math.max(3, Math.round(num(n.polygonCount, ctx, 3)));
  paintShape(poly, n, ctx);
  var r = num(n.cornerRadius, ctx, null);
  if (r != null) {
    poly.cornerRadius = Math.max(0, r);
    bindField(poly, 'cornerRadius', n.cornerRadius, ctx);
  }
  return poly;
}

// ── Path: imported through SVG so relative / shorthand commands work ──────

function escapeAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function createPath(n, ctx, parent) {
  var geometry = str(n.geometry, ctx);
  if (!geometry) {
    warn('Path without geometry skipped', n.name || n.id);
    return null;
  }
  var rule = str(n.fillRule, ctx) === 'evenodd' ? 'evenodd' : 'nonzero';
  var pathEl = '<path d="' + escapeAttr(geometry) + '" fill="#000000" fill-rule="' + rule + '"/>';
  var inLayout = inLayoutOf(parent, n, ctx);
  var ws = sizeSpec(n.width, ctx), hs = sizeSpec(n.height, ctx);
  var vb = Array.isArray(n.viewBox) && n.viewBox.length === 4 ? n.viewBox.map(Number) : null;
  var node, vec;

  if (vb && vb[2] > 0 && vb[3] > 0) {
    // viewBox maps an SVG region onto the node box: let the SVG importer place it
    var bw = safeSize(initialSize(ws, parent ? parent.contentW : null, inLayout), vb[2]);
    var bh = safeSize(initialSize(hs, parent ? parent.contentH : null, inLayout), vb[3]);
    node = figma.createNodeFromSvg(
      '<svg xmlns="http://www.w3.org/2000/svg" width="' + bw + '" height="' + bh +
      '" viewBox="' + vb.join(' ') + '" preserveAspectRatio="none">' + pathEl + '</svg>');
    node.name = n.name || 'Path';
    node.fills = [];
    node.clipsContent = false;
    vec = node.findOne(function(c) { return c.type === 'VECTOR'; });
  } else {
    // Without a size the SVG imports as a group, which Figma deletes once emptied
    var wrap = figma.createNodeFromSvg('<svg xmlns="http://www.w3.org/2000/svg">' + pathEl + '</svg>');
    vec = wrap.findOne(function(c) { return c.type === 'VECTOR'; });
    if (vec) figma.currentPage.appendChild(vec);
    if (!wrap.removed) wrap.remove();
    if (vec) {
      // Default viewBox = tight bbox of the geometry, stretched onto the node box
      var gw = vec.width, gh = vec.height;
      var w = safeSize(initialSize(ws, parent ? parent.contentW : null, inLayout), gw);
      var h = safeSize(initialSize(hs, parent ? parent.contentH : null, inLayout), gh);
      if (gw >= 0.01 && gh >= 0.01) vec.resize(w, h);
    }
    node = vec;
  }
  if (!vec) {
    if (node && !node.removed) node.remove();
    warn('Path geometry could not be parsed', n.name || n.id);
    return null;
  }
  vec.name = n.name || 'Path';
  paintShape(vec, n, ctx);
  return node;
}

// ─────────────────────────────────────────────────────────────────────────────
// ICONS (SVG fetched by the UI, one tinted template per icon + colour)
// ─────────────────────────────────────────────────────────────────────────────

function iconTemplate(key, paints) {
  var cacheKey = key + '|' + JSON.stringify(paints);
  var cached = B.iconTemplates[cacheKey];
  if (cached !== undefined) return cached;
  var svg = B.icons[key];
  var tpl = null;
  if (svg) {
    try {
      tpl = figma.createNodeFromSvg(svg);
      tpl.x = -100000;
      tpl.y = -100000;
      tpl.fills = [];
      tpl.clipsContent = false;
      if (paints.length) {
        // Stroke icons (lucide, feather) get strokes tinted, filled ones fills
        tpl.findAll(function() { return true; }).forEach(function(ch) {
          if ('fills' in ch && Array.isArray(ch.fills) && ch.fills.length) assignPaints(ch, 'fills', paints);
          if ('strokes' in ch && Array.isArray(ch.strokes) && ch.strokes.length) assignPaints(ch, 'strokes', paints);
        });
      }
    } catch (e) {
      warn('Icon SVG could not be imported', key);
      tpl = null;
    }
  }
  B.iconTemplates[cacheKey] = tpl;
  return tpl;
}

function createIcon(n, ctx, parent) {
  var spec = iconSpec(n, ctx);
  var inLayout = inLayoutOf(parent, n, ctx);
  var w = safeSize(initialSize(sizeSpec(n.width, ctx), parent ? parent.contentW : null, inLayout), 24);
  var h = safeSize(initialSize(sizeSpec(n.height, ctx), parent ? parent.contentH : null, inLayout), 24);
  var paints = parsePaints(n.fill, ctx, null);
  var tpl = spec ? iconTemplate(spec.key, paints) : null;

  if (!tpl) {
    if (spec) warn('Icon not available (kept as an empty box)', spec.key);
    var box = figma.createFrame();
    box.name = n.name || (spec ? spec.name : 'Icon');
    box.fills = [];
    box.resize(w, h);
    return box;
  }

  var icon = tpl.clone();
  figma.currentPage.appendChild(icon);
  icon.name = n.name || spec.name;
  // "The icon is scaled to fit the width and height"
  var s = Math.min(w / icon.width, h / icon.height);
  if (isFinite(s) && s > 0 && Math.abs(s - 1) > 1e-6) icon.rescale(s);
  if (Math.abs(icon.width - w) > 0.01 || Math.abs(icon.height - h) > 0.01) {
    var dx = (w - icon.width) / 2, dy = (h - icon.height) / 2;
    icon.resizeWithoutConstraints(w, h);
    icon.children.forEach(function(ch) { ch.x += dx; ch.y += dy; });
  }
  applyEffects(icon, n.effect, ctx);
  return icon;
}

// ─────────────────────────────────────────────────────────────────────────────
// TEXT
// textGrowth: auto (default, no wrap, width ignored) · fixed-width (wraps,
// height grows) · fixed-width-height. Text without a fill is invisible.
// ─────────────────────────────────────────────────────────────────────────────

function createText(n, ctx, parent) {
  var text = figma.createText();
  text.name = n.name || 'Text';
  text.fontName = B.fonts(fontRequest(n, ctx));

  var size = num(n.fontSize, ctx, null);
  if (size != null && size >= 1) text.fontSize = size;
  // "$6,000 a term" is copy, not a variable: only known names are resolved
  var content = isVarRef(n.content, ctx) ? resolve(n.content, ctx) : n.content;
  text.characters = content == null ? '' : String(content);

  var ls = num(n.letterSpacing, ctx, null);
  if (ls != null) text.letterSpacing = { value: ls, unit: 'PIXELS' };
  var lh = num(n.lineHeight, ctx, null);
  if (lh != null) text.lineHeight = { value: lh * 100, unit: 'PERCENT' };   // multiplier → %

  var ta = str(n.textAlign, ctx);
  text.textAlignHorizontal = ta === 'center' ? 'CENTER' : ta === 'right' ? 'RIGHT' : ta === 'justify' ? 'JUSTIFIED' : 'LEFT';
  var tv = str(n.textAlignVertical, ctx);
  text.textAlignVertical = tv === 'middle' ? 'CENTER' : tv === 'bottom' ? 'BOTTOM' : 'TOP';
  if (bool(n.underline, ctx, false)) text.textDecoration = 'UNDERLINE';
  else if (bool(n.strikethrough, ctx, false)) text.textDecoration = 'STRIKETHROUGH';
  var href = str(n.href, ctx);
  if (href && text.characters.length) try { text.hyperlink = { type: 'URL', value: href }; } catch (_) {}

  assignPaints(text, 'fills', parsePaints(n.fill, ctx, { node: text, prop: 'fills' }));
  applyStroke(text, n, ctx);
  applyEffects(text, n.effect, ctx);

  bindField(text, 'fontSize', n.fontSize, ctx);
  bindField(text, 'letterSpacing', n.letterSpacing, ctx);
  if (isVarRef(n.content, ctx)) bindField(text, 'characters', n.content, ctx);
  // Only when Figma has that family: a link to a missing font would show as missing
  var fam = str(n.fontFamily, ctx);
  if (fam && text.fontName.family.toLowerCase() === fam.toLowerCase()) bindField(text, 'fontFamily', n.fontFamily, ctx);

  var growth = str(n.textGrowth, ctx) || 'auto';
  if (growth === 'auto') {
    text.textAutoResize = 'WIDTH_AND_HEIGHT';
  } else {
    var inLayout = inLayoutOf(parent, n, ctx);
    var w = safeSize(initialSize(sizeSpec(n.width, ctx), parent ? parent.contentW : null, inLayout), 1);
    if (growth === 'fixed-width-height') {
      var h = safeSize(initialSize(sizeSpec(n.height, ctx), parent ? parent.contentH : null, inLayout), text.height);
      text.resize(w, h);
      text.textAutoResize = 'NONE';
    } else {
      text.resize(w, Math.max(1, text.height));
      text.textAutoResize = 'HEIGHT';
    }
  }
  return text;
}

// ─────────────────────────────────────────────────────────────────────────────
// CANVAS NOTES & PLACEHOLDERS
// ─────────────────────────────────────────────────────────────────────────────

var NOTE_COLORS = { note: '#FFF3B0', prompt: '#E3ECFF', context: '#ECECEC' };

function createNote(n, ctx, parent) {
  var frame = createFrame({
    type: 'frame', name: n.name || n.type, layout: 'vertical', padding: 12, cornerRadius: 6,
    fill: NOTE_COLORS[n.type], width: n.width != null ? n.width : 240, height: n.height,
    layoutPosition: n.layoutPosition,
    children: [{
      type: 'text', name: 'Content', content: n.content, textGrowth: 'fixed-width', width: 'fill_container',
      fontFamily: n.fontFamily, fontSize: n.fontSize != null ? n.fontSize : 14, fontWeight: n.fontWeight,
      lineHeight: n.lineHeight, fill: '#1E1E1E',
    }],
  }, ctx, parent, true);
  return frame;
}

function createPlaceholder(n, ctx, parent) {
  warn('Live ' + n.type + ' content cannot be imported (placeholder added)', n.name || n.id);
  return createFrame({
    type: 'frame', name: n.name || n.type, layout: 'vertical', justifyContent: 'center', alignItems: 'center',
    width: n.width != null ? n.width : 400, height: n.height != null ? n.height : 300,
    fill: '#F2F2F2', stroke: '#C4C4C4', strokeWidth: 1, cornerRadius: n.cornerRadius,
    layoutPosition: n.layoutPosition,
    children: [{
      type: 'text', name: 'Label', fill: '#6B6B6B', fontSize: 13,
      content: n.type + (n.url ? ' · ' + n.url : n.scriptUri ? ' · ' + n.scriptUri : ''),
    }],
  }, ctx, parent, true);
}
