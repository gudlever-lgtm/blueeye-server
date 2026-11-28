'use strict';

// The ladder registry is the source of truth for what a rung is, what order is
// legal and what a threshold may be — imported rather than restated, so the
// settings panel and the walk can never disagree about either. Every ladder
// keeps its own configuration, because "which rungs run" means something
// different for each of them.
const ladders = require('../connectionTest/ladders');

const { DEFAULT_CATEGORIES, listCategories } = require('../flows/categories');
const { baseUrlBlockedReason } = require('../integrations/ssrfGuard');
const { resolveAlertingEnabled, refreshEffectiveEnabled } = require('../analysis/alerting/config');
const {
  isProviderId, resolveBaseUrl, defaultModel, inferProvider, listProvidersSafe, getProvider,
} = require('../analysis/assistantProviders');
const { MONITOR_SOURCES } = require('../validation/agentValidation');
const { parseCidr } = require('../discovery/cidr');
const { normalizeSecurity, validateSecurity, mergeSecurity } = require('../auth/securityPolicy');
const { parseWindow } = require('../lib/updateWindow');
const {
  validateAttackIndication, checkCoherence, mergeAttackIndication, sourceOf: attackSourceOf,
  SECTIONS: ATTACK_SECTIONS,
} = require('./attackIndicationSettings');

// Traffic sources that make sense as a fleet-wide default. SNMP is excluded: it
// needs a per-device host, so it can only be configured per agent, never as a
// blanket default.
const DEFAULT_SOURCE_CHOICES = MONITOR_SOURCES.filter((s) => s !== 'snmp');

// The shipped analysis + retention defaults. At module scope, and exported,
// because the dashboard's Insights guide prints them as the "Default" column
// and test/guides.test.js pins that column to these objects — a default that
// moves here fails the build rather than quietly making a guide untrue.
const MODULE_ANALYSIS_DEFAULTS = {
  analysisEnabled: true, assistantEnabled: false,
  critSigma: 4.0, warnSigma: 3.0, baselineDays: 7, minSamples: 200, verifySettleMinutes: 5,
};
const MODULE_RETENTION_DEFAULTS = {
  enabled: true, rawRetentionDays: 7, rollupRetentionDays: 90, findingRetentionDays: 365, rollupIntervalMinutes: 60,
  deviceCounterRetentionDays: 14,
};
// Mirrors mysql-conf/binlog.cnf (259200s = 3 days, 268435456 bytes = 256 MB) —
// the file is what a fresh install boots with; these are what Settings shows
// until an admin overrides them.
const MODULE_BINLOG_DEFAULTS = { enabled: true, expireLogsDays: 3, maxBinlogSizeMb: 256 };

// Parses a list of integers, keeping only unique values within [min, max].
// Returns null if the result is empty or the cap is exceeded.
function uniqInts(arr, min, max, cap) {
  if (!Array.isArray(arr)) return null;
  const out = [];
  const seen = new Set();
  for (const v of arr) {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) return null;
    if (seen.has(n)) continue;
    seen.add(n);
    out.push(n);
    if (out.length > cap) return null;
  }
  return out.length ? out : null;
}

// Builds a 400 error carrying a field -> message map; the settings routes turn
// it into a "Validation failed" response. Thrown by the set* methods.
function badRequest(message, details) {
  const err = new Error(message);
  err.statusCode = 400;
  err.details = details;
  return err;
}

// Runtime-editable settings, backed by the app_settings store and overlaid on
// the env defaults. The map tile source and the traffic-type categories are
// editable from the UI; everything else stays env-driven. Validation lives here
// so the route stays thin.
// `liveAttack` is the attack-indication config the four detectors read on every
// run — one mutable object per section, built from the environment at boot and
// updated in place by setAttackIndication and applyStoredOverrides. The same
// live-object seam liveAnalysis and liveAlerting use, and for the same reason:
// the detectors run on timers and must not each hold a snapshot taken when the
// process started.
function createSettingsService({ settingsRepo, config, liveAnalysis = null, liveRetention = null, liveAlerting = null, liveGeo = null, liveGeoCity = null, liveAttack = null, livePublicUrl = null, secretBox = null, dbPool = null }) {
  // Encrypt/decrypt the assistant API key for storage at rest (AES-256-GCM via
  // secretBox, the same scheme integration credentials + the LDAP bind password
  // use). When no box is wired (some tests) values pass through as plaintext. A
  // stored legacy plaintext key (from before encryption) is returned as-is and
  // re-encrypted on the next save, so the migration is transparent — no data step.
  const encKey = (v) => {
    const s = v || '';
    return secretBox && s ? secretBox.encrypt(s) : s;
  };
  const decKey = (v) => {
    const s = v || '';
    if (!secretBox || !secretBox.isEncrypted(s)) return s;
    try { return secretBox.decrypt(s); } catch { return ''; } // tampered / rotated key ⇒ treat as unset
  };
  function mapDefaults() {
    return {
      tileUrl: config.geo.tileUrl,
      attribution: config.geo.tileAttribution,
      maxZoom: config.geo.tileMaxZoom,
      geocodeUrl: config.geo.geocodeUrl,
    };
  }

  // Loads a stored settings override; a read error is treated as "no override".
  async function loadOverride(key) {
    try {
      return await settingsRepo.get(key);
    } catch {
      return null;
    }
  }

  // Effective map config: stored override merged over the env defaults.
  async function getMap() {
    const override = await loadOverride('map');
    const o = override && typeof override === 'object' ? override : {};
    return { ...mapDefaults(), ...o };
  }

  function validateMap(patch) {
    const errors = {};
    const value = {};
    if (patch.tileUrl !== undefined) {
      const u = String(patch.tileUrl).trim();
      if (!/^https?:\/\//i.test(u) || !u.includes('{z}') || !u.includes('{x}') || !u.includes('{y}') || u.length > 500) {
        errors.tileUrl = 'tileUrl must be an http(s) URL containing {z}, {x} and {y}';
      } else {
        value.tileUrl = u;
      }
    }
    if (patch.attribution !== undefined) {
      const a = String(patch.attribution);
      if (a.length > 300) errors.attribution = 'attribution must be at most 300 characters';
      else value.attribution = a;
    }
    if (patch.maxZoom !== undefined) {
      const z = Number(patch.maxZoom);
      if (!Number.isInteger(z) || z < 1 || z > 22) errors.maxZoom = 'maxZoom must be an integer between 1 and 22';
      else value.maxZoom = z;
    }
    if (patch.geocodeUrl !== undefined) {
      const g = String(patch.geocodeUrl).trim();
      if (g !== '' && (!/^https?:\/\//i.test(g) || g.length > 500)) errors.geocodeUrl = 'geocodeUrl must be an http(s) URL';
      else value.geocodeUrl = g;
    }
    return { errors: Object.keys(errors).length ? errors : null, value };
  }

  // Validates + persists a (partial) map config; returns the new effective map.
  async function setMap(patch) {
    const { errors, value } = validateMap(patch || {});
    if (errors) throw badRequest('invalid map settings', errors);
    const current = await getMap();
    const merged = { tileUrl: current.tileUrl, attribution: current.attribution, maxZoom: current.maxZoom, geocodeUrl: current.geocodeUrl, ...value };
    await settingsRepo.set('map', merged);
    return merged;
  }

  // ---- GeoIP database (Settings → Map) ------------------------------------
  // The offline GeoIP/ASN range CSV the server uses to place public hop/flow IPs
  // by country (see docs/geo.md). Env-driven by default (GEOIP_DB_PATH); an admin
  // can override the path here and reload it live (liveGeo.reload) — no restart,
  // so a freshly-built DB starts geolocating immediately. We store only a path
  // (the DB is a large on-disk file), never its contents.
  function geoEnvPath() {
    return (config.geo && config.geo.dbPath) || '';
  }
  function geoCityEnvPath() {
    return (config.geo && config.geo.cityDbPath) || '';
  }

  // The city-level table (traceroute hop placement only). Same override rules
  // as the country table: a settings path wins over the env path. `include`
  // decides whether "Update now" also builds it — on unless turned off.
  function cityStatus(o) {
    const hasPath = typeof o.cityDbPath === 'string';
    const envPath = geoCityEnvPath();
    const st = liveGeoCity && typeof liveGeoCity.status === 'function'
      ? liveGeoCity.status()
      : { configured: false, size: 0, error: null, loading: false };
    return {
      dbPath: hasPath ? o.cityDbPath : envPath,
      source: hasPath ? 'settings' : (envPath ? 'env' : null),
      configured: !!st.configured,
      ranges: st.size || 0,
      loading: !!st.loading,
      error: st.error || null,
      include: o.includeCity !== false,
      lastBuild: o.cityBuild || null,
    };
  }
  function reloadCity(dbPath) {
    if (!liveGeoCity || typeof liveGeoCity.reload !== 'function') return;
    // Streams in the background; status() reports `loading` meanwhile.
    Promise.resolve(liveGeoCity.reload({ dbPath: dbPath || '' })).catch(() => { /* status carries the error */ });
  }

  // Effective GeoIP status: the configured path (settings override or env), where
  // it came from, whether the live provider actually has ranges loaded, plus the
  // auto-update toggle and the last in-app build (month/ranges/time).
  async function getGeoip() {
    const override = await loadOverride('geoip');
    const o = override && typeof override === 'object' ? override : {};
    const hasPath = typeof o.dbPath === 'string';
    const envPath = geoEnvPath();
    const dbPath = hasPath ? o.dbPath : envPath;
    const st = liveGeo && typeof liveGeo.status === 'function'
      ? liveGeo.status()
      : { configured: false, size: 0, source: null, error: null };
    return {
      dbPath,
      source: hasPath ? 'settings' : (envPath ? 'env' : null),
      configured: !!st.configured,
      ranges: st.size || 0,
      error: st.error || null,
      autoUpdate: o.autoUpdate === true, // opt-in (egress only when an admin enables it)
      lastBuild: o.build || null,
      city: cityStatus(o),
    };
  }

  function validateGeoip(patch) {
    const p = patch && typeof patch === 'object' ? patch : {};
    const errors = {};
    const value = {};
    if (p.dbPath !== undefined) {
      const s = String(p.dbPath).trim();
      if (s.length > 1024) errors.dbPath = 'dbPath must be at most 1024 characters';
      else value.dbPath = s; // '' clears the override → fall back to env / disabled
    }
    if (p.autoUpdate !== undefined) value.autoUpdate = p.autoUpdate === true || p.autoUpdate === 'true';
    if (p.cityDbPath !== undefined) {
      const s = String(p.cityDbPath).trim();
      if (s.length > 1024) errors.cityDbPath = 'cityDbPath must be at most 1024 characters';
      else value.cityDbPath = s; // '' clears the override → fall back to env / none
    }
    if (p.includeCity !== undefined) value.includeCity = !(p.includeCity === false || p.includeCity === 'false');
    return { errors: Object.keys(errors).length ? errors : null, value };
  }

  // Merges a partial geoip override (path and/or auto-update flag) onto the stored
  // one and live-reloads the provider from the effective path. Clearing the path
  // also drops the stale build metadata. Returns the new status (ranges loaded ⇒
  // 0 means a wrong/unreadable path, surfaced rather than failing silently).
  async function setGeoip(patch) {
    const { errors, value } = validateGeoip(patch || {});
    if (errors) throw badRequest('invalid geoip settings', errors);
    const cur = await loadOverride('geoip');
    const o = cur && typeof cur === 'object' ? { ...cur } : {};
    if (value.dbPath !== undefined) {
      if (value.dbPath === '') { delete o.dbPath; delete o.build; }
      else o.dbPath = value.dbPath;
    }
    if (value.autoUpdate !== undefined) o.autoUpdate = value.autoUpdate;
    if (value.cityDbPath !== undefined) {
      if (value.cityDbPath === '') { delete o.cityDbPath; delete o.cityBuild; }
      else o.cityDbPath = value.cityDbPath;
    }
    if (value.includeCity !== undefined) {
      if (value.includeCity) delete o.includeCity; else o.includeCity = false;
    }
    await settingsRepo.set('geoip', Object.keys(o).length ? o : null);
    const eff = await getGeoip();
    if (liveGeo && typeof liveGeo.reload === 'function') {
      try { liveGeo.reload({ dbPath: eff.dbPath || '' }); } catch { /* status reflects configured:false */ }
    }
    // Only a path change reloads the city table: it is large, and toggling
    // `includeCity` must not throw away a table that is already loaded.
    if (value.cityDbPath !== undefined) reloadCity(eff.city.dbPath);
    return await getGeoip();
  }

  // Records a freshly built database (path + month/ranges/time) from the in-app
  // updater, preserving the auto-update flag, and live-reloads the provider.
  // `city` ({ dbPath, ranges }) is present when the same run also built the
  // city table.
  async function recordGeoipBuild({ dbPath, month = null, ranges = 0, city = null }) {
    const cur = await loadOverride('geoip');
    const o = cur && typeof cur === 'object' ? { ...cur } : {};
    o.dbPath = String(dbPath);
    o.build = { builtAt: new Date().toISOString(), month, ranges };
    if (city && city.dbPath) {
      o.cityDbPath = String(city.dbPath);
      o.cityBuild = { builtAt: o.build.builtAt, month, ranges: city.ranges || 0 };
    }
    await settingsRepo.set('geoip', o);
    if (liveGeo && typeof liveGeo.reload === 'function') {
      try { liveGeo.reload({ dbPath: o.dbPath }); } catch { /* status reflects configured:false */ }
    }
    if (city && city.dbPath) reloadCity(o.cityDbPath);
    return getGeoip();
  }

  // ---- Traffic-type categories (DNS, Facebook, ...) -----------------------
  // Effective list: a stored override replaces the built-in defaults wholesale
  // (so a removed default stays removed). Empty/absent override -> defaults.
  async function getFlowCategories() {
    const override = await loadOverride('flowCategories');
    return Array.isArray(override) && override.length ? override.map((c) => ({ ...c })) : listCategories();
  }

  function validateFlowCategories(list) {
    if (!Array.isArray(list)) return { errors: { _: 'must be an array of categories' } };
    if (list.length > 100) return { errors: { _: 'too many categories (max 100)' } };
    const errors = {};
    const value = [];
    const seen = new Set();
    list.forEach((c, i) => {
      const at = `#${i + 1}`;
      if (!c || typeof c !== 'object') { errors[at] = 'must be an object'; return; }
      const id = String(c.id || '').trim();
      if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(id)) { errors[at] = 'id must be 1-32 chars of [a-z0-9_-]'; return; }
      if (seen.has(id)) { errors[at] = `duplicate id "${id}"`; return; }
      seen.add(id);
      const label = String(c.label || '').trim();
      if (!label || label.length > 60) { errors[at] = 'label is required (max 60 chars)'; return; }
      const kind = c.kind === 'asn' ? 'asn' : c.kind === 'port' ? 'port' : null;
      if (!kind) { errors[at] = 'kind must be "port" or "asn"'; return; }
      if (kind === 'port') {
        const ports = uniqInts(c.ports, 1, 65535, 200);
        if (!ports) { errors[at] = 'ports must be 1-200 integers in 1..65535'; return; }
        value.push({ id, label, kind, ports });
      } else {
        const asns = uniqInts(c.asns, 1, 4294967295, 500);
        if (!asns) { errors[at] = 'asns must be 1-500 positive integers'; return; }
        value.push({ id, label, kind, asns });
      }
    });
    return Object.keys(errors).length ? { errors } : { value };
  }

  // Validates + persists the full category list; returns the stored list.
  async function setFlowCategories(list) {
    const { errors, value } = validateFlowCategories(list);
    if (errors) throw badRequest('invalid flow categories', errors);
    await settingsRepo.set('flowCategories', value);
    return value;
  }

  // Clears the override so the built-in defaults apply again.
  async function resetFlowCategories() {
    await settingsRepo.set('flowCategories', null);
    return listCategories(DEFAULT_CATEGORIES);
  }

  // ---- Maintenance windows / alert silencing ------------------------------
  // Stored as { windows: [{ id, name, scope, targetId?, from, to }] }. During an
  // active window the dispatcher suppresses notifications (findings still record).
  const SCOPES = ['global', 'agent', 'location'];

  async function getMaintenance() {
    let override = null;
    try { override = await settingsRepo.get('maintenance'); } catch { override = null; }
    const windows = override && Array.isArray(override.windows) ? override.windows : [];
    return { windows };
  }

  function validateMaintenance(patch) {
    const p = patch && typeof patch === 'object' ? patch : {};
    const list = Array.isArray(p.windows) ? p.windows : null;
    if (!list) return { errors: { windows: 'windows must be an array' } };
    if (list.length > 50) return { errors: { windows: 'too many windows (max 50)' } };
    const errors = {};
    const value = [];
    const seen = new Set();
    list.forEach((w, i) => {
      const at = `#${i + 1}`;
      if (!w || typeof w !== 'object') { errors[at] = 'must be an object'; return; }
      let id = String(w.id || '').trim();
      if (id && !/^[a-z0-9][a-z0-9-]{0,39}$/i.test(id)) { errors[at] = 'id must be 1-40 chars of [a-z0-9-]'; return; }
      if (!id) id = `mw-${Date.now().toString(36)}-${i}`;
      if (seen.has(id)) { errors[at] = `duplicate id "${id}"`; return; }
      seen.add(id);
      const name = String(w.name || '').trim();
      if (!name || name.length > 100) { errors[at] = 'name is required (max 100 chars)'; return; }
      const scope = SCOPES.includes(w.scope) ? w.scope : null;
      if (!scope) { errors[at] = `scope must be one of ${SCOPES.join(', ')}`; return; }
      const out = { id, name, scope };
      if (scope !== 'global') {
        const tid = Number(w.targetId);
        if (!Number.isInteger(tid) || tid <= 0) { errors[at] = 'targetId (positive integer) is required for agent/location scope'; return; }
        out.targetId = tid;
      }
      const from = new Date(w.from);
      const to = new Date(w.to);
      if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) { errors[at] = 'from/to must be valid dates'; return; }
      if (from.getTime() >= to.getTime()) { errors[at] = 'from must be before to'; return; }
      out.from = from.toISOString();
      out.to = to.toISOString();
      value.push(out);
    });
    return Object.keys(errors).length ? { errors } : { value };
  }

  async function setMaintenance(patch) {
    const { errors, value } = validateMaintenance(patch || {});
    if (errors) { const err = new Error('invalid maintenance windows'); err.statusCode = 400; err.details = errors; throw err; }
    await settingsRepo.set('maintenance', { windows: value });
    return { windows: value };
  }

  // ---- Analysis thresholds (Settings → Analysis) ----------------------
  // Editable subset of the analysis config; the AI assistant + secrets stay
  // env-only. Defaults mirror src/analysis/config.js and live at module scope
  // (below) so the dashboard's Insights guide can be pinned to them.
  const ANALYSIS_DEFAULTS = MODULE_ANALYSIS_DEFAULTS;

  function num(patch, key, min, max, isInt, errors, value) {
    if (patch[key] === undefined) return;
    const n = Number(patch[key]);
    const ok = (isInt ? Number.isInteger(n) : Number.isFinite(n)) && n >= min && n <= max;
    if (!ok) errors[key] = `${key} must be ${isInt ? 'an integer' : 'a number'} between ${min} and ${max}`;
    else value[key] = n;
  }
  function bool(patch, key, value) {
    if (patch[key] === undefined) return;
    value[key] = patch[key] === true || patch[key] === 'true';
  }

  function validateAnalysis(patch) {
    const p = patch && typeof patch === 'object' ? patch : {};
    const errors = {};
    const value = {};
    bool(p, 'analysisEnabled', value);
    num(p, 'critSigma', 0.5, 20, false, errors, value);
    num(p, 'warnSigma', 0.5, 20, false, errors, value);
    num(p, 'baselineDays', 1, 90, true, errors, value);
    num(p, 'minSamples', 10, 100000, true, errors, value);
    num(p, 'verifySettleMinutes', 0, 1440, true, errors, value);
    return { errors: Object.keys(errors).length ? errors : null, value };
  }

  async function getAnalysis() {
    const override = await loadOverride('analysis');
    const o = override && typeof override === 'object' ? override : {};
    const base = { ...ANALYSIS_DEFAULTS, ...(liveAnalysis || {}), ...o };
    return {
      analysisEnabled: !!base.analysisEnabled, assistantEnabled: !!base.assistantEnabled,
      critSigma: base.critSigma, warnSigma: base.warnSigma, baselineDays: base.baselineDays, minSamples: base.minSamples,
      verifySettleMinutes: base.verifySettleMinutes,
    };
  }

  async function setAnalysis(patch) {
    const { errors, value } = validateAnalysis(patch || {});
    if (errors) throw badRequest('invalid analysis settings', errors);
    const current = await getAnalysis();
    const merged = { ...current, ...value };
    await settingsRepo.set('analysis', { analysisEnabled: merged.analysisEnabled, critSigma: merged.critSigma, warnSigma: merged.warnSigma, baselineDays: merged.baselineDays, minSamples: merged.minSamples, verifySettleMinutes: merged.verifySettleMinutes });
    if (liveAnalysis) Object.assign(liveAnalysis, value); // live-apply (consumers read lazily)
    return merged;
  }

  // ---- Retention windows (Settings → Retention) ----------------------
  const RETENTION_DEFAULTS = MODULE_RETENTION_DEFAULTS;

  function validateRetention(patch) {
    const p = patch && typeof patch === 'object' ? patch : {};
    const errors = {};
    const value = {};
    bool(p, 'enabled', value);
    num(p, 'rawRetentionDays', 1, 3650, true, errors, value);
    num(p, 'rollupRetentionDays', 1, 3650, true, errors, value);
    num(p, 'findingRetentionDays', 1, 3650, true, errors, value);
    num(p, 'deviceCounterRetentionDays', 1, 3650, true, errors, value);
    return { errors: Object.keys(errors).length ? errors : null, value };
  }

  async function getRetention() {
    const override = await loadOverride('retention');
    const o = override && typeof override === 'object' ? override : {};
    const base = { ...RETENTION_DEFAULTS, ...(liveRetention || {}), ...o };
    return {
      enabled: !!base.enabled, rawRetentionDays: base.rawRetentionDays, rollupRetentionDays: base.rollupRetentionDays,
      findingRetentionDays: base.findingRetentionDays, rollupIntervalMinutes: base.rollupIntervalMinutes,
      deviceCounterRetentionDays: base.deviceCounterRetentionDays,
    };
  }

  async function setRetention(patch) {
    const { errors, value } = validateRetention(patch || {});
    if (errors) throw badRequest('invalid retention settings', errors);
    const current = await getRetention();
    const merged = { ...current, ...value };
    await settingsRepo.set('retention', { enabled: merged.enabled, rawRetentionDays: merged.rawRetentionDays, rollupRetentionDays: merged.rollupRetentionDays, findingRetentionDays: merged.findingRetentionDays, deviceCounterRetentionDays: merged.deviceCounterRetentionDays });
    if (liveRetention) Object.assign(liveRetention, value);
    return merged;
  }

  // ---- Binary logs (Settings → Retention) ---------------------------------
  // MySQL's own retention: how long binlog files are kept before auto-purge,
  // and how big one file grows before rotating. Ships env/file-configured
  // (mysql-conf/binlog.cnf); an admin can override both here, same pattern as
  // the data-retention windows above. Unlike those, there is no app-side
  // config object to mutate — the only way to make it real is `SET GLOBAL` on
  // the MySQL connection itself, which needs a privilege the app's DB user may
  // not have, so applying it is best-effort and the result (ok/error) is
  // surfaced back to the admin rather than failing the save: the setting is
  // still persisted and re-applied on every boot/edit until it succeeds.
  const BINLOG_DEFAULTS = MODULE_BINLOG_DEFAULTS;
  let binlogStatus = { applied: null, error: null, appliedAt: null };

  function validateBinlog(patch) {
    const p = patch && typeof patch === 'object' ? patch : {};
    const errors = {};
    const value = {};
    bool(p, 'enabled', value);
    num(p, 'expireLogsDays', 1, 365, true, errors, value);
    num(p, 'maxBinlogSizeMb', 1, 1024, true, errors, value);
    return { errors: Object.keys(errors).length ? errors : null, value };
  }

  // Applies a config ({ enabled, expireLogsDays, maxBinlogSizeMb }) to the live
  // MySQL server. `enabled: false` means "never auto-purge" (seconds = 0),
  // mirroring how data-retention's own `enabled` flag works. Never throws —
  // the outcome lands in binlogStatus for getBinlog to report.
  async function applyBinlogToMysql(cfg) {
    if (!dbPool) { binlogStatus = { applied: false, error: 'no database connection available', appliedAt: null }; return; }
    try {
      const seconds = cfg.enabled ? cfg.expireLogsDays * 86400 : 0;
      const bytes = cfg.maxBinlogSizeMb * 1024 * 1024;
      await dbPool.query('SET GLOBAL binlog_expire_logs_seconds = ?', [seconds]);
      await dbPool.query('SET GLOBAL max_binlog_size = ?', [bytes]);
      binlogStatus = { applied: true, error: null, appliedAt: new Date().toISOString() };
    } catch (err) {
      binlogStatus = { applied: false, error: err.message, appliedAt: null };
    }
  }

  async function getBinlog() {
    const override = await loadOverride('binlog');
    const o = override && typeof override === 'object' ? override : {};
    const merged = { ...BINLOG_DEFAULTS, ...o };
    return {
      enabled: !!merged.enabled, expireLogsDays: merged.expireLogsDays, maxBinlogSizeMb: merged.maxBinlogSizeMb,
      applied: binlogStatus.applied, error: binlogStatus.error,
    };
  }

  async function setBinlog(patch) {
    const { errors, value } = validateBinlog(patch || {});
    if (errors) throw badRequest('invalid binary log settings', errors);
    const current = await getBinlog();
    const merged = { enabled: current.enabled, expireLogsDays: current.expireLogsDays, maxBinlogSizeMb: current.maxBinlogSizeMb, ...value };
    await settingsRepo.set('binlog', { enabled: merged.enabled, expireLogsDays: merged.expireLogsDays, maxBinlogSizeMb: merged.maxBinlogSizeMb });
    await applyBinlogToMysql(merged);
    return getBinlog();
  }

  // ---- Events (Settings → Events) -----------------------------------------
  // Bulk actions on the Events page. `bulkMax` is how many ids ONE bulk
  // transition may carry: each id costs a read, a guarded write and an audit
  // row, so the number bounds the request's work — it is not a guess at what an
  // operator might select. 500 is the historical default.
  //
  // `bulkAll` decides whether the filter-scoped form exists at all: "move
  // everything matching what I am looking at", one statement, one audit row,
  // no cap. That is the only way to clear a thousand-event backlog, and it is
  // also the one action that can move rows nobody scrolled past — so a site
  // that does not want it can turn it off, and the API then refuses it.
  const EVENTS_DEFAULTS = { bulkMax: 500, bulkAll: true };

  function validateEvents(patch) {
    const p = patch && typeof patch === 'object' ? patch : {};
    const errors = {};
    const value = {};
    num(p, 'bulkMax', 1, 5000, true, errors, value);
    bool(p, 'bulkAll', value);
    return { errors: Object.keys(errors).length ? errors : null, value };
  }

  async function getEvents() {
    const override = await loadOverride('events');
    const o = override && typeof override === 'object' ? override : {};
    const base = { ...EVENTS_DEFAULTS, ...o };
    // A stored value out of range reads as the default rather than as itself:
    // the cap is a safety bound, and a corrupted row must not widen it.
    const max = Number.isInteger(base.bulkMax) && base.bulkMax >= 1 && base.bulkMax <= 5000
      ? base.bulkMax
      : EVENTS_DEFAULTS.bulkMax;
    return { bulkMax: max, bulkAll: !!base.bulkAll };
  }

  async function setEvents(patch) {
    const { errors, value } = validateEvents(patch || {});
    if (errors) throw badRequest('invalid event settings', errors);
    const merged = { ...(await getEvents()), ...value };
    await settingsRepo.set('events', merged);
    return merged;
  }

  // ---- The address agents are told to use (Settings → Agents) -------------
  //
  // Every install script, every update one-liner and every enrolled agent's
  // launcher carries ONE address: the one this server told them to use. It has
  // lived in BLUEEYE_PUBLIC_URL, an env var — and an env var is answered by
  // somebody with a shell and a redeploy, while the address changes for reasons
  // that reach the dashboard first: a certificate arrives, a proxy starts
  // forcing https, a hostname moves.
  //
  // What that cost, once: a proxy began redirecting http to https. The stored
  // address still said http. A WebSocket handshake does not follow redirects,
  // so the fleet spent a day logging `handshake failed: HTTP 301` while the
  // dashboard — reached over https by the same people — said nothing at all.
  //
  // So it is a setting, it wins over the env var (the more specific, more
  // recent answer, exactly as the recording publicUrl already works), and the
  // dashboard checks it against the address IT was loaded from on every render.
  //
  // HTTPS IS THE DEFAULT. An agent carries its token and the customer's network
  // metadata on that connection, and a stored http:// address is nearly always
  // inherited rather than chosen — so one is accepted, stored as it was typed,
  // and reported as a problem rather than silently honoured. `allowHttp` is how
  // a deliberate plain-HTTP deployment on an internal network says so.
  const PUBLIC_URL_DEFAULTS = { publicUrl: '', allowHttp: false };

  function validatePublicUrl(patch) {
    const p = patch && typeof patch === 'object' ? patch : {};
    const errors = {};
    const value = {};
    bool(p, 'allowHttp', value);
    if (p.publicUrl !== undefined) {
      const raw = String(p.publicUrl == null ? '' : p.publicUrl).trim().replace(/\/+$/, '');
      if (!raw) value.publicUrl = ''; // cleared: fall back to the env var, then the request
      else {
        let url = null;
        try { url = new URL(raw); } catch { url = null; }
        if (!url) errors.publicUrl = 'that does not look like a full address (https://host)';
        else if (url.protocol !== 'https:' && url.protocol !== 'http:') errors.publicUrl = 'the address must start with https:// or http://';
        else if (!url.hostname) errors.publicUrl = 'the address needs a hostname';
        else if (url.search || url.hash) errors.publicUrl = 'the address must not carry a query or fragment';
        else if (url.pathname && url.pathname !== '/') errors.publicUrl = 'the address must not carry a path — agents append their own';
        else value.publicUrl = `${url.protocol}//${url.host}`;
      }
    }
    return { errors: Object.keys(errors).length ? errors : null, value };
  }

  async function getPublicUrl() {
    const override = await loadOverride('publicUrl');
    const o = override && typeof override === 'object' ? override : {};
    const base = { ...PUBLIC_URL_DEFAULTS, ...o };
    const configured = String(base.publicUrl || '').trim().replace(/\/+$/, '');
    const envUrl = String(config.publicUrl || '').trim().replace(/\/+$/, '');
    return {
      // What an admin set here. Empty means "nobody has", not "http://".
      publicUrl: configured,
      allowHttp: !!base.allowHttp,
      // What the env var says, shown beside it so an operator can see which
      // of the two is in force rather than guessing.
      envPublicUrl: envUrl,
      // The one that actually goes into install scripts.
      effective: configured || envUrl,
    };
  }

  async function setPublicUrl(patch) {
    const { errors, value } = validatePublicUrl(patch || {});
    if (errors) throw badRequest('invalid server address', errors);
    const current = await getPublicUrl();
    const merged = { publicUrl: current.publicUrl, allowHttp: current.allowHttp, ...value };
    await settingsRepo.set('publicUrl', merged);
    // The enroll router reads this per request and cannot await a database
    // read, so the live object is what it sees — the same seam liveAnalysis and
    // liveAttack use, and for the same reason: an address changed in Settings
    // must be in the next install script, not after the next restart.
    applyPublicUrlToLive(merged);
    return getPublicUrl();
  }

  function applyPublicUrlToLive(stored) {
    if (!livePublicUrl) return;
    const o = stored && typeof stored === 'object' ? stored : {};
    livePublicUrl.publicUrl = String(o.publicUrl || '').trim().replace(/\/+$/, '') || String(config.publicUrl || '');
    livePublicUrl.allowHttp = !!o.allowHttp;
  }

  // ---- Throughput health thresholds (Settings → Analysis) -----------------
  // Flags an agent on the Overview when its latest speed test falls below these
  // Mbps floors. Disabled by default — "too slow" depends on the link, so
  // nothing is flagged until an admin sets a floor.
  const THROUGHPUT_DEFAULTS = { enabled: false, downWarnMbps: 0, downBadMbps: 0, upWarnMbps: 0, upBadMbps: 0 };

  function validateThroughput(patch) {
    const p = patch && typeof patch === 'object' ? patch : {};
    const errors = {};
    const value = {};
    bool(p, 'enabled', value);
    num(p, 'downWarnMbps', 0, 1000000, false, errors, value);
    num(p, 'downBadMbps', 0, 1000000, false, errors, value);
    num(p, 'upWarnMbps', 0, 1000000, false, errors, value);
    num(p, 'upBadMbps', 0, 1000000, false, errors, value);
    return { errors: Object.keys(errors).length ? errors : null, value };
  }

  async function getThroughput() {
    const override = await loadOverride('throughput');
    const o = override && typeof override === 'object' ? override : {};
    const base = { ...THROUGHPUT_DEFAULTS, ...o };
    return {
      enabled: !!base.enabled,
      downWarnMbps: base.downWarnMbps, downBadMbps: base.downBadMbps,
      upWarnMbps: base.upWarnMbps, upBadMbps: base.upBadMbps,
    };
  }

  async function setThroughput(patch) {
    const { errors, value } = validateThroughput(patch || {});
    if (errors) throw badRequest('invalid throughput settings', errors);
    const current = await getThroughput();
    const merged = { ...current, ...value };
    await settingsRepo.set('throughput', merged);
    return merged;
  }

  // ---- The diagnostic ladder (Settings → Diagnostics) ----------------------
  //
  // Which rungs the ladder walks, in what order, against which ports, at which
  // thresholds. The defaults ARE the shipped ladder, so a deployment that never
  // opens this panel behaves exactly as it did before.
  //
  // The order is checked here rather than clamped: an operator who drags TLS
  // above TCP gets a 400 that says why, because silently putting it back would
  // leave the screen showing an order the server is not walking. Everything
  // else is clamped in ladder.js's resolveConfig, which is the last line before
  // a walk and has to cope with a row written by an older version.
  // One ladder's configuration. The order is CHECKED rather than clamped: an
  // operator who drags TLS above TCP gets a 400 that says why, because silently
  // putting it back would leave the screen showing an order the server is not
  // walking. Everything else is clamped by the ladder's own `clamp`, which is
  // the last line before a walk and has to cope with a row an older version
  // wrote.
  function validateLadderPatch(def, patch) {
    const p = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
    const errors = {};
    const value = {};

    if (p.order !== undefined) {
      const why = ladders.validateOrder(def, p.order);
      if (why) errors.order = why;
      else value.order = [...p.order];
    }
    if (p.enabled !== undefined) {
      if (!p.enabled || typeof p.enabled !== 'object' || Array.isArray(p.enabled)) {
        errors.enabled = 'enabled must be an object of rung → true/false';
      } else {
        const out = {};
        for (const [k, v] of Object.entries(p.enabled)) {
          if (!def.layers.includes(k)) { errors.enabled = `"${k}" is not a rung of ${def.id}`; break; }
          if (typeof v !== 'boolean') { errors.enabled = `enabled.${k} must be true or false`; break; }
          out[k] = v;
        }
        if (!errors.enabled) value.enabled = out;
      }
    }
    if (p.ports !== undefined) {
      if (!Object.prototype.hasOwnProperty.call(def.extras, 'ports')) errors.ports = `${def.id} has no ports to set`;
      else {
        const list = Array.isArray(p.ports) ? p.ports : null;
        if (!list || list.length === 0) errors.ports = 'ports must be a non-empty list of port numbers';
        else if (list.length > 8) errors.ports = 'at most 8 ports — every one is a probe pushed on every run';
        else if (!list.every((n) => Number.isInteger(n) && n > 0 && n <= 65535)) errors.ports = 'each port must be an integer between 1 and 65535';
        else value.ports = [...new Set(list)];
      }
    }
    // The numeric knobs, checked against the range the ladder itself accepts:
    // a value this lets through that `clamp` would then drop would be a setting
    // that saves and does nothing.
    for (const [k, def0] of Object.entries(def.extras)) {
      if (k === 'ports' || p[k] === undefined) continue;
      if (typeof def0 !== 'number') { errors[k] = `${k} is not a number setting`; continue; }
      const kept = def.clamp({ [k]: p[k] });
      if (!Object.prototype.hasOwnProperty.call(kept, k)) errors[k] = `${k} is out of range for ${def.id}`;
      else value[k] = kept[k];
    }
    for (const k of Object.keys(p)) {
      if (k !== 'order' && k !== 'enabled' && !Object.prototype.hasOwnProperty.call(def.extras, k)) {
        errors[k] = `${def.id} has no setting called "${k}"`;
      }
    }

    return { errors: Object.keys(errors).length ? errors : null, value };
  }

  // Every ladder's effective configuration, keyed by id. What this returns is
  // what the ladders will actually do — resolveConfig is the same function the
  // walk calls, never a tidier version of it.
  async function getLadders() {
    const override = await loadOverride('ladders');
    const stored = override && typeof override === 'object' ? override : {};
    const out = {};
    for (const def of ladders.all()) out[def.id] = ladders.resolveConfig(def, stored[def.id]);
    return out;
  }

  // One ladder's configuration, by id.
  async function getLadder(id = ladders.REACHABILITY) {
    const all = await getLadders();
    return all[id] || null;
  }

  async function setLadder(id, patch) {
    const def = ladders.get(id);
    if (!def) throw badRequest('unknown ladder', { ladder: `"${id}" is not a ladder — one of: ${ladders.ids().join(', ')}` });
    const { errors, value } = validateLadderPatch(def, patch || {});
    if (errors) throw badRequest(`invalid ${def.id} ladder settings`, errors);
    const current = await getLadders();
    const merged = {
      ...current[def.id],
      ...value,
      // `enabled` is a patch of its own: naming one rung must not switch the
      // others off.
      enabled: { ...current[def.id].enabled, ...(value.enabled || {}) },
    };
    const override = await loadOverride('ladders');
    await settingsRepo.set('ladders', { ...(override && typeof override === 'object' ? override : {}), [def.id]: merged });
    return merged;
  }

  // ---- Agent management (Settings → Agents) -------------------------------
  // `autoInstallTools`: when on, a probe that fails because a diagnostic tool is
  // missing on the host (e.g. "traceroute not installed") triggers the server to
  // auto-push an install-tool command to that agent. OFF by default — installing
  // software on customer machines should be a deliberate opt-in. The agent still
  // enforces its own allowlist, so this can only ever install known tools.
  //
  // `defaultTrafficSource` / `defaultSflowHsflowd`: the traffic source stamped
  // onto each agent when it enrolls (its monitor_config), so a fleet can be
  // brought up on e.g. sFlow without editing every agent by hand. Per-agent
  // Edit always wins.
  //
  // THE DEFAULT IS sFlow, AND hsflowd COMES WITH IT. `proc` reads
  // /proc/net/dev: interface byte counters, and nothing else. It cannot answer
  // who talked to whom, on which port — so every flow screen on a fresh install
  // was empty, under a message explaining that the agent would have to be
  // reconfigured before the product's central feature worked at all. A default
  // that makes the main screens say "nothing here" is the wrong default.
  //
  // The two values are one decision, not two. An sFlow source with no exporter
  // collects nothing: the agent binds its collector and waits for datagrams
  // that never come, which is WORSE than proc, because proc at least produces
  // interface rates. `defaultSflowHsflowd` self-provisions the agent's local
  // hsflowd so the host samples its own packets into that collector. Turning
  // the source on without it would be shipping the empty screen again.
  //
  // Docker agents defer to the hsflowd sidecar and are unaffected by the
  // second flag; a host where hsflowd cannot be built reports the reason
  // through sflow.status and keeps running.
  // Auto-update is OFF by default, and that is a decision, not an oversight: it
  // means the server pushes code to a customer's hosts only once someone has said
  // it may. Turning it on is what makes a fleet of two hundred agents updatable
  // without two hundred clicks — and what reaches the agents that are online for
  // ten minutes a day, because they ask for their own update when they connect.
  //
  // `autoUpdateWindow` bounds WHEN an agent may restart itself, in the agent's
  // own local time ('HH:MM-HH:MM', empty = any time). A monitoring agent
  // restarting mid-incident is its own kind of outage.
  // `autoUpdateBatch` is how many agents a fleet rollout moves at once, so a bad
  // release costs a batch rather than the fleet.
  const AGENTS_DEFAULTS = {
    autoInstallTools: false,
    defaultTrafficSource: 'sflow',
    defaultSflowHsflowd: true,
    autoUpdate: false,
    autoUpdateWindow: '',
    autoUpdateBatch: 10,
  };

  function validateAgents(patch) {
    const p = patch && typeof patch === 'object' ? patch : {};
    const errors = {};
    const value = {};
    bool(p, 'autoInstallTools', value);
    if (p.defaultTrafficSource !== undefined) {
      const s = String(p.defaultTrafficSource);
      if (!DEFAULT_SOURCE_CHOICES.includes(s)) {
        errors.defaultTrafficSource = `defaultTrafficSource must be one of: ${DEFAULT_SOURCE_CHOICES.join(', ')}`;
      } else {
        value.defaultTrafficSource = s;
      }
    }
    bool(p, 'defaultSflowHsflowd', value);
    bool(p, 'autoUpdate', value);
    if (p.autoUpdateWindow !== undefined) {
      const w = String(p.autoUpdateWindow || '').trim();
      if (w && !parseWindow(w)) {
        errors.autoUpdateWindow = 'autoUpdateWindow must be HH:MM-HH:MM (24-hour, agent local time) or empty';
      } else {
        value.autoUpdateWindow = w;
      }
    }
    if (p.autoUpdateBatch !== undefined) {
      const n = Number(p.autoUpdateBatch);
      if (!Number.isInteger(n) || n < 1 || n > 500) {
        errors.autoUpdateBatch = 'autoUpdateBatch must be an integer between 1 and 500';
      } else {
        value.autoUpdateBatch = n;
      }
    }
    return { errors: Object.keys(errors).length ? errors : null, value };
  }

  async function getAgents() {
    const override = await loadOverride('agents');
    const o = override && typeof override === 'object' ? override : {};
    const base = { ...AGENTS_DEFAULTS, ...o };
    const src = DEFAULT_SOURCE_CHOICES.includes(base.defaultTrafficSource) ? base.defaultTrafficSource : 'proc';
    const window = parseWindow(base.autoUpdateWindow) ? String(base.autoUpdateWindow).trim() : '';
    const batch = Number.isInteger(base.autoUpdateBatch) && base.autoUpdateBatch >= 1 && base.autoUpdateBatch <= 500
      ? base.autoUpdateBatch
      : AGENTS_DEFAULTS.autoUpdateBatch;
    return {
      autoInstallTools: !!base.autoInstallTools,
      defaultTrafficSource: src,
      defaultSflowHsflowd: !!base.defaultSflowHsflowd,
      autoUpdate: !!base.autoUpdate,
      autoUpdateWindow: window,
      autoUpdateBatch: batch,
    };
  }

  async function setAgents(patch) {
    const { errors, value } = validateAgents(patch || {});
    if (errors) throw badRequest('invalid agent settings', errors);
    const merged = { ...(await getAgents()), ...value };
    await settingsRepo.set('agents', merged);
    return merged;
  }

  // Builds the monitor_config a newly enrolled agent should start with, from the
  // Settings → Agents default. Returns null for the plain `proc` default (so the
  // agent row stays unstamped and the /me/config `proc` fallback applies), or a
  // validated monitor_config object otherwise. Per-agent Edit always overrides it.
  async function getDefaultMonitorConfig() {
    const a = await getAgents();
    if (a.defaultTrafficSource === 'sflow') {
      return a.defaultSflowHsflowd ? { source: 'sflow', sflow: { hsflowd: true } } : { source: 'sflow' };
    }
    if (a.defaultTrafficSource === 'netflow') return { source: 'netflow' };
    return null; // proc (or anything unrecognised) → leave unstamped
  }

  // ---- AI assistant (Settings → AI assistant) -----------------------------
  // The opt-in LLM assistant's enable flag, PROVIDER, API key, model and (for the
  // "Other"/custom provider) endpoint URL — editable at runtime (admin) instead of
  // env-only. Presets (Mistral, Scaleway, Ollama, …) carry their own endpoint; the
  // custom provider takes an admin-supplied base URL. Defaults come from the
  // env-loaded analysis config (liveAnalysis), so existing .env deployments keep
  // working (the provider is inferred from the base URL when unset). The API key is
  // a secret: stored in app_settings but NEVER returned by the API — reads expose
  // only whether a key is set, plus a short masked hint. baseUrl is non-secret.
  function assistantDefaults() {
    const a = liveAnalysis || {};
    const provider = a.assistantProvider || inferProvider(a.assistantBaseUrl || '');
    return {
      enabled: !!a.assistantEnabled,
      provider,
      apiKey: a.assistantApiKey || '',
      model: a.assistantModel || defaultModel(provider),
      baseUrl: a.assistantBaseUrl || '',
    };
  }

  // Effective assistant config INCLUDING the raw key — server-internal only
  // (used to live-apply onto the running assistant; never sent to a client).
  async function getAssistant() {
    const override = await loadOverride('assistant');
    const o = override && typeof override === 'object' ? override : {};
    const base = { ...assistantDefaults(), ...o };
    const provider = isProviderId(base.provider) ? base.provider : 'mistral';
    return {
      enabled: !!base.enabled,
      provider,
      apiKey: decKey(base.apiKey), // encrypted at rest → plaintext for internal use
      model: base.model || defaultModel(provider),
      baseUrl: base.baseUrl || '',
    };
  }

  // The client-safe view: the provider + effective endpoint + whether a key is set
  // (+ a masked hint), never the key itself. The custom provider's stored base URL
  // round-trips so the admin can see/edit it; presets report their fixed endpoint.
  function redactAssistant(a) {
    const key = a.apiKey || '';
    const provider = isProviderId(a.provider) ? a.provider : 'mistral';
    return {
      enabled: !!a.enabled,
      provider,
      model: a.model || defaultModel(provider),
      baseUrl: resolveBaseUrl(provider, a.baseUrl),
      apiKeySet: key !== '',
      apiKeyHint: key ? `••••${key.slice(-4)}` : '',
    };
  }
  async function getAssistantSafe() {
    return { ...redactAssistant(await getAssistant()), providers: listProvidersSafe() };
  }

  function validateAssistant(patch) {
    const p = patch && typeof patch === 'object' ? patch : {};
    const errors = {};
    const value = {};
    bool(p, 'enabled', value);
    if (p.provider !== undefined) {
      const id = String(p.provider).trim();
      if (!isProviderId(id)) errors.provider = 'provider must be one of the supported providers';
      else value.provider = id;
    }
    if (p.model !== undefined) {
      const m = String(p.model).trim();
      if (m === '' || m.length > 100 || !/^[\w.:-]+$/.test(m)) errors.model = 'model must be 1-100 chars of letters, digits and . _ - :';
      else value.model = m;
    }
    // baseUrl is only meaningful for the custom provider; it must be an http(s)
    // URL. Self-hosted/loopback targets are allowed on purpose (an on-box LLM is
    // a legitimate, encouraged use), so no SSRF guard here.
    if (p.baseUrl !== undefined) {
      const u = String(p.baseUrl).trim();
      if (u === '') value.baseUrl = '';
      else if (!/^https?:\/\//i.test(u) || u.length > 500) errors.baseUrl = 'baseUrl must be an http(s) URL (max 500 characters)';
      else value.baseUrl = u;
    }
    // apiKey is write-only. clearApiKey removes it; an empty apiKey is ignored,
    // so saving the form without retyping the key never wipes it by accident.
    if (p.clearApiKey === true || p.clearApiKey === 'true') {
      value.apiKey = '';
    } else if (p.apiKey !== undefined) {
      const k = String(p.apiKey).trim();
      if (k === '') { /* leave the stored key unchanged */ }
      else if (k.length > 300) errors.apiKey = 'apiKey must be at most 300 characters';
      else value.apiKey = k;
    }
    return { errors: Object.keys(errors).length ? errors : null, value };
  }

  // Validates + persists the assistant config and live-applies it onto the
  // running analysis config so the assistant picks it up without a restart.
  // Returns the redacted (key-free) view.
  async function setAssistant(patch) {
    const { errors, value } = validateAssistant(patch || {});
    if (errors) throw badRequest('invalid assistant settings', errors);
    const current = await getAssistant();
    const merged = { ...current, ...value };
    // A custom-endpoint provider (the "Other" option or Azure OpenAI, both of
    // which have no fixed preset URL) is useless without an endpoint URL — and
    // would otherwise silently fall back to Mistral, calling the wrong service.
    const prov = getProvider(merged.provider);
    if (prov && prov.custom && String(merged.baseUrl || '').trim() === '') {
      throw badRequest('invalid assistant settings', { baseUrl: 'a base URL is required for this provider' });
    }
    // Fall back to the provider's default model when none is set.
    if (!merged.model) merged.model = defaultModel(merged.provider);
    // Persist the key ENCRYPTED at rest; the live config below keeps the plaintext
    // (the assistant needs it to authenticate to the provider).
    await settingsRepo.set('assistant', {
      enabled: merged.enabled, provider: merged.provider, apiKey: encKey(merged.apiKey), model: merged.model, baseUrl: merged.baseUrl || '',
    });
    if (liveAnalysis) {
      liveAnalysis.assistantEnabled = merged.enabled;
      liveAnalysis.assistantProvider = merged.provider;
      liveAnalysis.assistantApiKey = merged.apiKey;
      liveAnalysis.assistantModel = merged.model;
      liveAnalysis.assistantBaseUrl = merged.baseUrl || '';
    }
    return redactAssistant(merged);
  }

  // ---- Alerting channels (Settings → Alerting) ----------------------------
  // Email/webhook/Matrix/syslog channel config — enable flags, per-channel
  // minimum severity, recipients/URLs/hosts, and the three secrets (SMTP
  // password + webhook HMAC + Matrix access token). Editable at runtime (admin)
  // instead of env-only, and live-applied onto
  // the running alerting config (liveAlerting) so the dispatcher + channels pick
  // edits up without a restart. Defaults come from the env-loaded alerting config,
  // so existing .env deployments keep working. The two secrets are write-only:
  // stored in app_settings but NEVER returned — reads expose only whether each is
  // set, plus a short masked hint.
  const SEVERITIES = ['INFO', 'WARN', 'CRIT'];
  const SYSLOG_PROTOS = ['udp', 'tcp'];
  const DEFAULT_COOLDOWN_MS = 15 * 60 * 1000;
  const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000;
  const sevOrDefault = (v, d) => { const s = String(v || '').toUpperCase(); return SEVERITIES.includes(s) ? s : d; };
  const asStr = (v, d = '') => (v == null ? d : String(v));
  const asPort = (v, d) => { const n = Number.parseInt(v, 10); return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : d; };

  // Normalises any config-ish object into the full effective shape (with secrets).
  // Used both for the env defaults (liveAlerting) and for a stored override, so a
  // value missing from either falls back to a sensible built-in default.
  //
  // The master switch is `enabledMode`: 'auto' (on iff a channel is
  // configured), 'on' or 'off' — see analysis/alerting/config.js. `enabled` in
  // this shape is the EFFECTIVE answer, derived from the mode and the channels.
  const ENABLED_MODES = ['auto', 'on', 'off'];
  // Whether the operator switched alerting off in the environment
  // (ALERTING_ENABLED=false), captured once at construction — liveAlerting is
  // later overwritten in place by stored settings, so it cannot be asked again.
  const envExplicitOff = !!liveAlerting && liveAlerting.enabledSetting === false;
  function modeOf(a) {
    if (ENABLED_MODES.includes(a.enabledMode)) return a.enabledMode;
    // The running config (env-loaded or live-applied) carries the setting as
    // true | false | null.
    if (Object.prototype.hasOwnProperty.call(a, 'enabledSetting')) {
      return a.enabledSetting === true ? 'on' : a.enabledSetting === false ? 'off' : 'auto';
    }
    // A row stored before the switch had three states. `true` was somebody
    // switching alerting on. `false` cannot be told apart from "never touched":
    // every channel-card save wrote the then-default false along with the
    // channel, which is exactly how a configured channel ended up silent. So a
    // stored false reads as automatic — on once a channel is configured — and
    // an explicit Off is one click away in the same screen that now says why.
    // EXCEPT when the environment says ALERTING_ENABLED=false: that is an
    // explicit operator Off, and an ambiguous legacy false must not turn
    // alerting on over it after an upgrade. (A legacy `true` was an admin
    // switching it on in the UI, which always replaced the env default.)
    if (a.enabled === true) return 'on';
    return envExplicitOff ? 'off' : 'auto';
  }
  const settingOf = (mode) => (mode === 'on' ? true : mode === 'off' ? false : null);
  function normAlerting(src) {
    const a = src && typeof src === 'object' ? src : {};
    const ch = a.channels || {};
    const e = ch.email || {}; const es = e.smtp || {};
    const w = ch.webhook || {};
    const m = ch.matrix || {};
    const s = ch.syslog || {};
    const out = {
      enabledMode: modeOf(a),
      enabled: false,
      cooldownMs: Number.isFinite(a.cooldownMs) ? a.cooldownMs : DEFAULT_COOLDOWN_MS,
      channels: {
        email: {
          enabled: !!e.enabled, minSeverity: sevOrDefault(e.minSeverity, 'WARN'),
          to: asStr(e.to), from: asStr(e.from) || 'blueeye@localhost',
          smtp: { host: asStr(es.host), port: asPort(es.port, 587), user: asStr(es.user), pass: asStr(es.pass), secure: !!es.secure },
        },
        webhook: { enabled: !!w.enabled, minSeverity: sevOrDefault(w.minSeverity, 'CRIT'), url: asStr(w.url), secret: asStr(w.secret) },
        matrix: {
          enabled: !!m.enabled, minSeverity: sevOrDefault(m.minSeverity, 'WARN'),
          homeserver: asStr(m.homeserver), roomId: asStr(m.roomId), accessToken: asStr(m.accessToken),
        },
        syslog: {
          enabled: !!s.enabled, minSeverity: sevOrDefault(s.minSeverity, 'INFO'),
          host: asStr(s.host), port: asPort(s.port, 514), proto: SYSLOG_PROTOS.includes(s.proto) ? s.proto : 'udp', appName: asStr(s.appName) || 'blueeye',
        },
      },
    };
    out.enabled = effectiveOf(out).enabled;
    return out;
  }
  // The effective switch + reason for a normalised config.
  function effectiveOf(cfg) {
    return resolveAlertingEnabled({ enabledSetting: settingOf(cfg.enabledMode), channels: cfg.channels });
  }

  // Effective alerting config INCLUDING the raw secrets — server-internal only
  // (used to persist + to live-apply onto the running config; never sent to a
  // client). A stored override replaces the env defaults wholesale.
  async function getAlerting() {
    const override = await loadOverride('alerting');
    return normAlerting(override || liveAlerting || {});
  }

  // The client-safe view: every editable field EXCEPT the two secrets, which are
  // reported only as "set or not" + a masked hint, never echoed.
  function redactAlerting(cfg) {
    const e = cfg.channels.email; const w = cfg.channels.webhook; const m = cfg.channels.matrix;
    const mask = (k) => (k ? `••••${k.slice(-4)}` : '');
    const eff = effectiveOf(cfg);
    return {
      // `enabled` is the effective answer (a boolean, as it always was);
      // `enabledMode` is the switch the admin sets and `enabledReason` why the
      // two agree or not.
      enabled: eff.enabled, enabledMode: cfg.enabledMode, enabledReason: eff.reason,
      configuredChannels: eff.configuredChannels,
      cooldownMs: cfg.cooldownMs,
      channels: {
        email: {
          enabled: e.enabled, minSeverity: e.minSeverity, to: e.to, from: e.from,
          smtp: { host: e.smtp.host, port: e.smtp.port, user: e.smtp.user, secure: e.smtp.secure },
          smtpPassSet: e.smtp.pass !== '', smtpPassHint: mask(e.smtp.pass),
        },
        webhook: {
          enabled: w.enabled, minSeverity: w.minSeverity, url: w.url,
          secretSet: w.secret !== '', secretHint: mask(w.secret),
        },
        // A Matrix access token is a bearer credential for the bot account —
        // same class as the SMTP password, so the same write-only treatment.
        matrix: {
          enabled: m.enabled, minSeverity: m.minSeverity, homeserver: m.homeserver, roomId: m.roomId,
          accessTokenSet: m.accessToken !== '', accessTokenHint: mask(m.accessToken),
        },
        syslog: { ...cfg.channels.syslog },
      },
    };
  }
  async function getAlertingSafe() {
    return redactAlerting(await getAlerting());
  }

  function validateAlerting(patch) {
    const p = patch && typeof patch === 'object' ? patch : {};
    const errors = {};
    const value = {};

    // The master switch: `enabledMode` (auto | on | off), or the older boolean
    // `enabled` (true → on, false → off, null/'auto' → auto).
    if (p.enabledMode !== undefined) {
      if (!ENABLED_MODES.includes(p.enabledMode)) errors.enabledMode = 'enabledMode must be auto, on or off';
      else value.enabledMode = p.enabledMode;
    } else if (p.enabled !== undefined) {
      if (p.enabled === null || p.enabled === 'auto') value.enabledMode = 'auto';
      else value.enabledMode = p.enabled === true || p.enabled === 'true' ? 'on' : 'off';
    }
    if (p.cooldownMs !== undefined) {
      const n = Number(p.cooldownMs);
      if (!Number.isInteger(n) || n < 0 || n > MAX_COOLDOWN_MS) errors.cooldownMs = `cooldownMs must be an integer between 0 and ${MAX_COOLDOWN_MS}`;
      else value.cooldownMs = n;
    }

    const chkBool = (obj, target, key) => { if (obj[key] !== undefined) target[key] = obj[key] === true || obj[key] === 'true'; };
    const chkSev = (obj, target, path) => {
      if (obj.minSeverity === undefined) return;
      const s = String(obj.minSeverity).toUpperCase();
      if (!SEVERITIES.includes(s)) errors[`${path}.minSeverity`] = 'minSeverity must be INFO, WARN or CRIT';
      else target.minSeverity = s;
    };
    const chkStr = (obj, target, key, max, path) => {
      if (obj[key] === undefined) return;
      const v = String(obj[key]).trim();
      if (v.length > max) errors[`${path}.${key}`] = `${key} must be at most ${max} characters`;
      else target[key] = v;
    };
    const chkPort = (obj, target, path) => {
      if (obj.port === undefined) return;
      const n = Number(obj.port);
      if (!Number.isInteger(n) || n < 1 || n > 65535) errors[`${path}.port`] = 'port must be an integer between 1 and 65535';
      else target.port = n;
    };
    // Permissive single-address check (allows local domains like blueeye@localhost).
    const emailish = (s) => /^[^\s@,]+@[^\s@,]+$/.test(s);

    // email
    if (p.email && typeof p.email === 'object') {
      const e = p.email; const ev = {};
      chkBool(e, ev, 'enabled'); chkSev(e, ev, 'email');
      if (e.to !== undefined) {
        const to = String(e.to).trim();
        const parts = to.split(',').map((x) => x.trim()).filter(Boolean);
        if (to.length > 500) errors['email.to'] = 'to must be at most 500 characters';
        else if (to !== '' && !parts.every(emailish)) errors['email.to'] = 'to must be a comma-separated list of e-mail addresses';
        else ev.to = to;
      }
      if (e.from !== undefined) {
        const from = String(e.from).trim();
        if (from.length > 200) errors['email.from'] = 'from must be at most 200 characters';
        else if (from !== '' && !emailish(from)) errors['email.from'] = 'from must be an e-mail address';
        else ev.from = from || 'blueeye@localhost';
      }
      const smtpIn = e.smtp && typeof e.smtp === 'object' ? e.smtp : {};
      const sv = {};
      chkStr(smtpIn, sv, 'host', 255, 'email.smtp');
      chkPort(smtpIn, sv, 'email.smtp');
      chkStr(smtpIn, sv, 'user', 255, 'email.smtp');
      chkBool(smtpIn, sv, 'secure');
      // pass is write-only: clear flag wipes it; a blank value is ignored so
      // saving the form without retyping the password never wipes it by accident.
      if (e.clearSmtpPass === true || e.clearSmtpPass === 'true') sv.pass = '';
      else if (smtpIn.pass !== undefined) {
        const k = String(smtpIn.pass);
        if (k.trim() === '') { /* keep the stored password */ }
        else if (k.length > 300) errors['email.smtp.pass'] = 'password must be at most 300 characters';
        else sv.pass = k;
      }
      if (Object.keys(sv).length) ev.smtp = sv;
      if (Object.keys(ev).length) value.email = ev;
    }

    // webhook
    if (p.webhook && typeof p.webhook === 'object') {
      const w = p.webhook; const wv = {};
      chkBool(w, wv, 'enabled'); chkSev(w, wv, 'webhook');
      if (w.url !== undefined) {
        const u = String(w.url).trim();
        let blocked = null;
        if (u !== '' && (!/^https?:\/\//i.test(u) || u.length > 500)) errors['webhook.url'] = 'url must be an http(s) URL (max 500 chars)';
        // SSRF guard: an alerting webhook is a server-side outbound POST, so a
        // private/loopback/link-local target turns the server into a network
        // pivot. Mirror the integrations validator (which already guards).
        else if (u !== '' && (blocked = baseUrlBlockedReason(u))) errors['webhook.url'] = blocked;
        else wv.url = u;
      }
      if (w.clearSecret === true || w.clearSecret === 'true') wv.secret = '';
      else if (w.secret !== undefined) {
        const k = String(w.secret);
        if (k.trim() === '') { /* keep the stored secret */ }
        else if (k.length > 300) errors['webhook.secret'] = 'secret must be at most 300 characters';
        else wv.secret = k;
      }
      if (Object.keys(wv).length) value.webhook = wv;
    }

    // matrix
    if (p.matrix && typeof p.matrix === 'object') {
      const m = p.matrix; const mv = {};
      chkBool(m, mv, 'enabled'); chkSev(m, mv, 'matrix');
      if (m.homeserver !== undefined) {
        const u = String(m.homeserver).trim();
        let blocked = null;
        if (u !== '' && (!/^https?:\/\//i.test(u) || u.length > 500)) errors['matrix.homeserver'] = 'homeserver must be an http(s) URL (max 500 chars)';
        // Same SSRF guard as the webhook URL. A self-hosted homeserver is very
        // often INSIDE the network, which is exactly the case the guard has to
        // get right — baseUrlBlockedReason allows a private target only where
        // the deployment has opted into it, so this does not block the normal
        // on-prem setup while still refusing an arbitrary pivot.
        else if (u !== '' && (blocked = baseUrlBlockedReason(u))) errors['matrix.homeserver'] = blocked;
        else mv.homeserver = u;
      }
      if (m.roomId !== undefined) {
        const r = String(m.roomId).trim();
        // An internal room id (!abc:example.dk), not an alias (#ops:example.dk):
        // an alias can be re-pointed at another room by whoever controls it,
        // which is not a property the alert channel should have.
        if (r !== '' && (!/^![^\s:]+:[^\s:]+$/.test(r) || r.length > 255)) {
          errors['matrix.roomId'] = 'roomId must be an internal room id like !abc:example.dk (not a #alias)';
        } else mv.roomId = r;
      }
      if (m.clearAccessToken === true || m.clearAccessToken === 'true') mv.accessToken = '';
      else if (m.accessToken !== undefined) {
        const k = String(m.accessToken);
        if (k.trim() === '') { /* keep the stored token */ }
        else if (k.length > 500) errors['matrix.accessToken'] = 'accessToken must be at most 500 characters';
        else mv.accessToken = k;
      }
      if (Object.keys(mv).length) value.matrix = mv;
    }

    // syslog
    if (p.syslog && typeof p.syslog === 'object') {
      const s = p.syslog; const sv = {};
      chkBool(s, sv, 'enabled'); chkSev(s, sv, 'syslog');
      chkStr(s, sv, 'host', 255, 'syslog');
      chkPort(s, sv, 'syslog');
      if (s.proto !== undefined) {
        const pr = String(s.proto).toLowerCase();
        if (!SYSLOG_PROTOS.includes(pr)) errors['syslog.proto'] = 'proto must be udp or tcp';
        else sv.proto = pr;
      }
      if (s.appName !== undefined) {
        const an = String(s.appName).trim();
        if (an === '' || an.length > 48 || !/^[\w.-]+$/.test(an)) errors['syslog.appName'] = 'appName must be 1-48 chars of letters, digits, . _ -';
        else sv.appName = an;
      }
      if (Object.keys(sv).length) value.syslog = sv;
    }

    return { errors: Object.keys(errors).length ? errors : null, value };
  }

  // Deep-merges the validated partial `value` onto the current full config.
  function mergeAlertingPatch(cur, value) {
    const out = JSON.parse(JSON.stringify(cur));
    if (value.enabledMode !== undefined) out.enabledMode = value.enabledMode;
    if (value.cooldownMs !== undefined) out.cooldownMs = value.cooldownMs;
    for (const name of ['email', 'webhook', 'matrix', 'syslog']) {
      const v = value[name];
      if (!v) continue;
      for (const k of Object.keys(v)) {
        if (k === 'smtp') Object.assign(out.channels.email.smtp, v.smtp);
        else out.channels[name][k] = v[k];
      }
    }
    out.enabled = effectiveOf(out).enabled;
    return out;
  }

  // Live-applies the merged config onto the running alerting config IN PLACE, so
  // the dispatcher (holds liveAlerting) and the channels (each hold a reference to
  // their channel sub-object, incl. email.smtp) all observe the change at once.
  function applyAlertingToLive(m) {
    const live = liveAlerting;
    if (!live) return;
    live.enabledSetting = settingOf(m.enabledMode);
    live.cooldownMs = m.cooldownMs;
    live.channels = live.channels || {};
    for (const name of ['email', 'webhook', 'matrix', 'syslog']) {
      live.channels[name] = live.channels[name] || {};
      const src = m.channels[name];
      for (const k of Object.keys(src)) {
        if (k === 'smtp') {
          live.channels.email.smtp = live.channels.email.smtp || {};
          Object.assign(live.channels.email.smtp, src.smtp);
        } else {
          live.channels[name][k] = src[k];
        }
      }
    }
    // The effective switch depends on the channels just applied (automatic
    // mode), so it is recomputed last.
    refreshEffectiveEnabled(live);
  }

  // Validates + persists the (partial) alerting config and live-applies it onto
  // the running config. Returns the redacted (secret-free) view.
  async function setAlerting(patch) {
    const { errors, value } = validateAlerting(patch || {});
    if (errors) throw badRequest('invalid alerting settings', errors);
    const current = await getAlerting();
    const merged = mergeAlertingPatch(current, value);
    await settingsRepo.set('alerting', merged);
    applyAlertingToLive(merged);
    return redactAlerting(merged);
  }

  // ---- TimescaleDB telemetry store (Settings → Database) ------------------
  // Read-only status for the optional telemetry store. Unlike every other tab
  // here this is deliberately NOT editable from the UI: the pg pool is built
  // once at boot from env (server.js), because a database connection is
  // deploy-time infrastructure — provisioned by deploy/install-timescale.sh,
  // not by an admin click. We surface the effective connection target (never
  // the password, only whether one is set) plus the fact that it's env-driven,
  // so the dashboard's "not configured" state comes with a how-to instead of a
  // dead end. Live size/reachability is reported separately by
  // GET /system/storage; this returns only the configured target. See
  // docs/storage-split-audit.md.
  function getTsdb() {
    const t = (config && config.tsdb) || {};
    return {
      enabled: !!t.enabled,
      host: t.host || null,
      port: t.port || null,
      user: t.user || null,
      database: t.database || null,
      connectionLimit: t.connectionLimit ?? null,
      connectionTimeoutMs: t.connectionTimeoutMs ?? null,
      passwordSet: !!(t.password && String(t.password).length),
      source: 'env',
      editable: false,
    };
  }

  // Re-applies persisted analysis/retention/assistant/alerting overrides onto the
  // live config objects at boot, so admin edits survive a restart. Best-effort.
  async function applyStoredOverrides() {
    try {
      const a = await settingsRepo.get('analysis');
      if (a && liveAnalysis) Object.assign(liveAnalysis, validateAnalysis(a).value);
    } catch { /* ignore */ }
    try {
      const r = await settingsRepo.get('retention');
      if (r && liveRetention) Object.assign(liveRetention, validateRetention(r).value);
    } catch { /* ignore */ }
    try {
      const a = await settingsRepo.get('assistant');
      if (a && liveAnalysis) {
        if (a.enabled !== undefined) liveAnalysis.assistantEnabled = !!a.enabled;
        if (a.provider !== undefined && isProviderId(a.provider)) liveAnalysis.assistantProvider = a.provider;
        if (a.apiKey !== undefined) liveAnalysis.assistantApiKey = decKey(a.apiKey); // stored encrypted → plaintext live

        if (a.model) liveAnalysis.assistantModel = a.model;
        if (a.baseUrl !== undefined) liveAnalysis.assistantBaseUrl = a.baseUrl || '';
      }
    } catch { /* ignore */ }
    try {
      const ai = await settingsRepo.get('attackIndication');
      if (ai) applyAttackToLive(ai);
    } catch { /* ignore */ }
    try {
      const pu = await settingsRepo.get('publicUrl');
      if (pu) applyPublicUrlToLive(pu);
    } catch { /* ignore */ }
    try {
      const al = await settingsRepo.get('alerting');
      if (al && liveAlerting) applyAlertingToLive(normAlerting(al));
    } catch { /* ignore */ }
    try {
      // Only override the env-loaded GeoIP path when an admin set one in Settings;
      // otherwise the provider keeps the path it already loaded at construction.
      const g = await settingsRepo.get('geoip');
      if (g && typeof g.dbPath === 'string' && liveGeo && typeof liveGeo.reload === 'function') {
        liveGeo.reload({ dbPath: g.dbPath });
      }
      if (g && typeof g.cityDbPath === 'string') reloadCity(g.cityDbPath);
    } catch { /* ignore */ }
    // Unlike the other overrides above, this one is applied even when nobody
    // has ever saved it: the shipped defaults (mysql-conf/binlog.cnf's values)
    // are never actually loaded by MySQL on their own — that file isn't
    // mounted into the db container — so without this, a fresh install (or
    // one where an admin never opened Settings → Retention) runs on MySQL's
    // own defaults (30-day expiry, 1 GiB files) with no purge at all.
    try {
      const b = await settingsRepo.get('binlog');
      await applyBinlogToMysql({ ...BINLOG_DEFAULTS, ...(b && typeof b === 'object' ? b : {}) });
    } catch { /* ignore */ }
  }

  // ---- Active-discovery scope (Admin → Discovery) -------------------------
  // Runtime-editable scan scope: CIDR ranges, port list, rate and address cap.
  // Overlays the env defaults (config.discovery) the same way the other settings
  // do. `enabled` stays env-only — turning network scanning ON is an operator
  // decision made where the server runs (DISCOVERY_ENABLED), not remotely; the UI
  // configures scope and can trigger manual scans regardless.
  function validateDiscovery(patch) {
    const p = patch && typeof patch === 'object' ? patch : {};
    const errors = {};
    const value = {};
    if (p.cidrs !== undefined) {
      if (!Array.isArray(p.cidrs)) errors.cidrs = 'cidrs must be an array of CIDR strings';
      else {
        const out = [];
        for (const c of p.cidrs) {
          const s = String(c == null ? '' : c).trim();
          if (!s) continue;
          if (!parseCidr(s)) { errors.cidrs = `invalid CIDR: ${s}`; break; }
          out.push(s);
        }
        if (!errors.cidrs) { if (out.length > 256) errors.cidrs = 'too many ranges (max 256)'; else value.cidrs = out; }
      }
    }
    if (p.ports !== undefined) {
      if (!Array.isArray(p.ports)) errors.ports = 'ports must be an array of port numbers';
      else if (p.ports.length === 0) value.ports = [];
      else {
        const ports = uniqInts(p.ports, 1, 65535, 100);
        if (!ports) errors.ports = 'ports must be up to 100 unique values in 1..65535';
        else value.ports = ports;
      }
    }
    num(p, 'rateLimit', 1, 10000, true, errors, value);
    num(p, 'addressCap', 1, 16777216, true, errors, value);
    num(p, 'intervalMinutes', 1, 10080, true, errors, value);
    return { errors: Object.keys(errors).length ? errors : null, value };
  }

  async function getDiscovery() {
    const override = await loadOverride('discovery');
    const o = override && typeof override === 'object' ? override : {};
    const base = config.discovery || {};
    const eff = {
      enabled: !!base.enabled,
      cidrs: Array.isArray(o.cidrs) ? o.cidrs : (base.cidrs || []),
      ports: Array.isArray(o.ports) ? o.ports : (base.ports || []),
      rateLimit: o.rateLimit != null ? o.rateLimit : (base.rateLimit != null ? base.rateLimit : 50),
      addressCap: o.addressCap != null ? o.addressCap : (base.addressCap != null ? base.addressCap : 65536),
      intervalMinutes: o.intervalMinutes != null ? o.intervalMinutes : (base.intervalMinutes != null ? base.intervalMinutes : 360),
    };
    // Which fields are set in the UI (settings) vs inherited from env — so the
    // admin panel can label the source and warn when scope is unconfigured.
    eff.source = { cidrs: Array.isArray(o.cidrs) ? 'settings' : 'env', ports: Array.isArray(o.ports) ? 'settings' : 'env' };
    eff.scopeConfigured = (eff.cidrs || []).length > 0;
    return eff;
  }

  async function setDiscovery(patch) {
    const { errors, value } = validateDiscovery(patch || {});
    if (errors) throw badRequest('invalid discovery settings', errors);
    const current = (await loadOverride('discovery')) || {};
    const merged = { ...current, ...value };
    await settingsRepo.set('discovery', {
      cidrs: Array.isArray(merged.cidrs) ? merged.cidrs : [],
      ports: Array.isArray(merged.ports) ? merged.ports : [],
      ...(merged.rateLimit != null ? { rateLimit: merged.rateLimit } : {}),
      ...(merged.addressCap != null ? { addressCap: merged.addressCap } : {}),
      ...(merged.intervalMinutes != null ? { intervalMinutes: merged.intervalMinutes } : {}),
    });
    return getDiscovery();
  }

  // ---- Attack indication (Settings → Attack indication) -------------------
  // The four detectors' thresholds and ignore lists: port scans, new external
  // networks, beaconing and the security-event rate rules. Env is the floor;
  // what an admin sets here overlays it and applies without a restart.
  // Rules + merge live in ./attackIndicationSettings.js. See
  // docs/attack-indication.md.
  async function getAttackIndication() {
    const override = await loadOverride('attackIndication');
    const eff = mergeAttackIndication(attackDefaults(), override);
    eff.source = attackSourceOf(override);
    return eff;
  }

  // The environment-loaded floor. Read from the LIVE object when the server
  // wired one, so a value already applied by a previous save is what the screen
  // shows; the {} fallback keeps a service built without it (tests, an older
  // wiring) answering a shape rather than throwing.
  function attackDefaults() {
    const a = liveAttack || {};
    return {
      scan: { ...(a.scan || {}) },
      newPeer: { ...(a.newPeer || {}) },
      beacon: { ...(a.beacon || {}) },
      securityEvents: { ...(a.securityEvents || {}) },
    };
  }

  async function setAttackIndication(patch) {
    const { errors, value } = validateAttackIndication(patch || {});
    if (errors) throw badRequest('invalid attack-indication settings', errors);
    const current = (await loadOverride('attackIndication')) || {};
    // Merge the patch into the STORED override (not into the effective config):
    // what is persisted stays the admin's own decisions, so a default that
    // moves in a later release still moves for a deployment that never set it.
    // Sections the admin has never touched must not be frozen into the store by
    // a save on another card, so only the keys actually present survive.
    const stored = {};
    for (const section of ATTACK_SECTIONS) {
      const touched = { ...(current[section] || {}), ...(value[section] || {}) };
      if (section === 'securityEvents') {
        // The rule table merges per RULE, not as one object: tuning the failed
        // login counts must not drop the ACL rule an admin set last month.
        const rules = { ...((current.securityEvents || {}).rules || {}) };
        for (const [type, r] of Object.entries((value.securityEvents || {}).rules || {})) {
          rules[type] = { ...(rules[type] || {}), ...r };
        }
        if (Object.keys(rules).length) touched.rules = rules; else delete touched.rules;
      }
      if (Object.keys(touched).length) stored[section] = touched;
    }
    const coherence = checkCoherence(mergeAttackIndication(attackDefaults(), stored));
    if (coherence) throw badRequest('invalid attack-indication settings', coherence);
    await settingsRepo.set('attackIndication', stored);
    applyAttackToLive(stored);
    return getAttackIndication();
  }

  // Applies a stored override onto the live objects the detectors read. Mutates
  // in place — the detectors hold a reference, not a copy.
  function applyAttackToLive(override) {
    if (!liveAttack) return;
    const merged = mergeAttackIndication(attackDefaults(), override);
    for (const section of ATTACK_SECTIONS) {
      if (!liveAttack[section]) continue;
      Object.assign(liveAttack[section], merged[section]);
    }
  }

  // ---- Baseline security (Settings → Authentication → Security) -----------
  // Password history depth, the opt-in password max age and the role-based IP
  // allowlist (migration 041). Always on, never licence-gated. The pure rules
  // live in src/auth/securityPolicy.js, shared with the request gate that
  // enforces them; the lock-out guard (an admin may not save an admin allowlist
  // that excludes the address they are saving from) needs the request, so it is
  // in src/routes/authSecurity.js.
  // `strict` lets a read error THROW instead of reading as "nothing stored":
  // the request gate's cache uses it to keep the last-known policy through a
  // database hiccup rather than silently dropping every allowlist.
  async function getSecurity({ strict = false } = {}) {
    return normalizeSecurity(strict ? await settingsRepo.get('security') : await loadOverride('security'));
  }

  async function setSecurity(patch) {
    const { errors, value } = validateSecurity(patch || {});
    if (errors) throw badRequest('invalid security settings', errors);
    const merged = mergeSecurity(await getSecurity(), value);
    await settingsRepo.set('security', merged);
    return merged;
  }

  return {
    getMap, setMap, validateMap,
    getGeoip, setGeoip, validateGeoip, recordGeoipBuild,
    getMaintenance, setMaintenance, validateMaintenance,
    getFlowCategories, setFlowCategories, resetFlowCategories, validateFlowCategories,
    getAnalysis, setAnalysis, validateAnalysis,
    getRetention, setRetention, validateRetention,
    getBinlog, setBinlog, validateBinlog,
    getDiscovery, setDiscovery, validateDiscovery,
    getAttackIndication, setAttackIndication, validateAttackIndication,
    getSecurity, setSecurity, validateSecurity,
    getThroughput, setThroughput, validateThroughput,
    getLadder, getLadders, setLadder, validateLadderPatch,
    getAgents, setAgents, validateAgents, getDefaultMonitorConfig,
    getEvents, setEvents, validateEvents,
    getPublicUrl, setPublicUrl, validatePublicUrl,
    getAssistant, getAssistantSafe, setAssistant, validateAssistant,
    getAlerting, getAlertingSafe, setAlerting, validateAlerting,
    getTsdb,
    applyStoredOverrides,
  };
}

module.exports = {
  createSettingsService,
  ANALYSIS_DEFAULTS: MODULE_ANALYSIS_DEFAULTS,
  RETENTION_DEFAULTS: MODULE_RETENTION_DEFAULTS,
};
