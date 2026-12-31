'use strict';
// The composition root: configuration, the two routers and the gate between them, every module made
// once with what it needs, then the server started. What each piece does is in its own file
// (docs/HUB-INTERNALS.md § 5 maps them); the order below is the order routes are registered in.
//
// First, so an error anywhere below reaches the ops responder (health/responder): uncaught exceptions,
// unhandled rejections and everything logged with console.error. An error logged with console.log is
// invisible to it, so log errors as errors.
const ops = require('./lib/report');
ops.install({ machine: 'fly', service: 'status-hub' });
const express = require('express');
const path = require('path');
const apns = require('./lib/apns');
const livemic = require('./lib/livemic');
const upgrade = require('./lib/upgrade');
const { createAuth, createGate, publishFallbackConfig } = require('./lib/auth');
const { createRowSigner } = require('./lib/rowsign');
const { createSignedSettings } = require('./lib/signedsetting');
const { etNowString, etStringAt } = require('./lib/dates');
const { lateMoment } = require('./lib/score');
const { timed } = require('./lib/timed');
const { createSettings } = require('./lib/settings');
const { createUsage } = require('./lib/usage');
const { createWatchBattery } = require('./lib/watchbattery');
const { createAlarmLog } = require('./lib/alarmlog');
const { createRowCache } = require('./lib/rowcache');
const { createDashboard } = require('./lib/dashboard');
const { createBadge } = require('./lib/badge');
const { createDevices } = require('./lib/devices');
const { createPhoneAlarms } = require('./lib/phonealarms');
const { createJobs } = require('./lib/jobs');
const { createRealtime } = require('./lib/realtime');
const { errorHandler, reportFailures } = require('./lib/httpfail');
const { PING, sessionClients, sseClients, pushDay, pushLists, pushVoice } = require('./lib/streams');

const PORT = process.env.PORT || 8080;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const HUB_PASSWORD = process.env.HUB_PASSWORD;
// No default: a fallback password would be a public one.
if (!HUB_PASSWORD) {
  console.error('HUB_PASSWORD is not set; refusing to start');
  process.exit(1);
}
// Device token: the kiosk, the bedroom TV and every machine client (lib/auth.js says how each sends it).
const TV_TOKEN = process.env.TV_TOKEN || '';
const HUB_SIGNING_KEY = process.env.HUB_SIGNING_KEY;
if (!HUB_SIGNING_KEY) {
  console.error('HUB_SIGNING_KEY is not set; refusing to start');
  process.exit(1);
}
const rowSigner = createRowSigner(HUB_SIGNING_KEY);   // lib/rowsign.js: door_commands carry its token
const auth = createAuth({ password: HUB_PASSWORD, deviceToken: TV_TOKEN, signingKey: HUB_SIGNING_KEY,
                          styleSearchToken: process.env.STYLE_SEARCH_TOKEN || '',
                          supabaseUrl: SUPABASE_URL, supabaseKey: SUPABASE_KEY });
auth.start();
publishFallbackConfig({ auth, supabaseUrl: SUPABASE_URL, supabaseKey: SUPABASE_KEY });
// Groq Whisper for the in-app voice button (same model the ESP/Jarvis path uses).
const GROQ_API_KEY = process.env.GROQ_API_KEY || '';
// Sentinel transcript the worker recognizes as "drop the resumed hub session" (manual reset).
// Must match RESET_SENTINEL in the voice-pipeline worker.
const VOICE_RESET_SENTINEL = '__RESET_CONTEXT__';
// A machine whose orchestrator has not beaten in this long is offline (lists and desk control).
const DESK_STALE_S = 90;   // 3 missed 30s beats

const app = express();
// Every 5xx answered below is reported to the ops responder as an error (lib/httpfail.js).
app.use(reportFailures());
// Every request from the watch app, with its answer: whether the wrist is reaching the hub at all, and
// what it is told, cannot otherwise be seen from here (the watch's own log rides the same connection).
app.use((req, res, next) => {
  const ua = String(req.headers['user-agent'] || '');
  if (!ua.startsWith('StatusHubWatch')) return next();
  const t = Date.now();
  console.log(`[watch-req] ${req.method} ${req.path} arrived ${ua.slice(0, 80)}`);
  res.on('finish', () => console.log(`[watch-req] ${req.method} ${req.path} ${res.statusCode} ${Date.now() - t}ms ${ua.slice(0, 80)}`));
  // A spoken send the watch abandoned before its answer is an occurrence, so it outlives Fly's log
  // buffer: present means the hub had the request and the wrist gave up; absent means it never
  // arrived. Streams close early by design and stay plain lines.
  const send = req.method === 'POST' && (req.path === '/api/voice-command' || req.path === '/api/sessions/followup');
  res.on('close', () => {
    if (res.writableFinished) return;
    const line = `[watch-req] ${req.method} ${req.path} closed early ${Date.now() - t}ms`;
    if (send) console.warn(line); else console.log(line);
  });
  next();
});
// Every handler may read `req.body` whether or not its route parses one. No body is parsed here: each
// route names its own parser, and only /login takes an HTML form.
app.use((req, res, next) => { req.body = req.body || {}; next(); });
// EVERY ROUTE IS ON ONE OF TWO ROUTERS, and that choice is its auth: `pub` answers anyone, `gated`
// only a signed-in request (`hubGate`, lib/auth.js). They are mounted here, once, so where in a file a
// route is defined has no bearing on who may call it. A route belongs on `pub` only when it has to be
// reachable signed out, and test/auth.test.js holds the list of every public path.
const pub = express.Router();
const gated = express.Router();
app.use(pub);
app.use(createGate(auth));
app.use(gated);

const { SURF_HTML } = require('./routes/pages')({ gated });

const { sb, sbRange, sbWrite, sbInsert, putSetting, sbUpsert, patiently } = require('./lib/supa')({ SUPABASE_KEY, SUPABASE_URL });
const cache = createRowCache({ sb });
const settings = createSettings({ sb, onDirty: cache.bump });
const { settingsAll, dirtySettings } = settings;
const usage = createUsage({ sb });
const watchBattery = createWatchBattery({ sbUpsert });
const { alarmLog, noteRinger, ringerReport } = createAlarmLog({ sbWrite });

const { buildSurf, dirtySurfHist, liveBuoy, liveWind, pushSurfLive, surfAlarms } = require('./routes/surf')({
  PING, SUPABASE_KEY, SUPABASE_URL, SURF_HTML, addressOf: auth.addressOf, alarmLog, etNowString, etStringAt, gated, pub, sb,
  sbRange, sbWrite, settingsAll,
});

const {
  HEAT_WEEKS, broadcast, buildStatus, maintenanceWithHistory, nutritionCore, paceOf, scoreOf, trainingCore,
} = createDashboard({
  buildSurf, buildUsage: usage.buildUsage, claudeUsageRow: usage.claudeUsageRow, etNowString,
  fetchDeskFocus: cache.fetchDeskFocus, groupRows: cache.groupRows, liveBuoy, liveWind,
  maintenanceMinDays: settings.maintenanceMinDays, maintenancePhase: settings.maintenancePhase,
  produceTargets: settings.produceTargets, routingConfig: settings.routingConfig, sb, sbRange, sbWrite, sseClients,
  statusEpoch: cache.epoch, surplusCal: settings.surplusCal,
});

require('./routes/public')({
  GROQ_API_KEY, HUB_PASSWORD, SUPABASE_KEY, SUPABASE_URL, auth, pub, sb, sbUpsert, sbWrite,
  settingsAll,
});

// THE SURF APP'S PAGE AND FEEDS ARE PUBLIC, and deliberately: Gnarcast (the surf-app repo) shows them
// with nothing to sign in to, and nothing in them is personal — a surf forecast, the wind and the
// buoys, all of it public NOAA and Surfline data. The page's bundle and stylesheets ride along,
// because it cannot render without them. The routes themselves are on `pub` where they are defined.
const serveStatic = express.static(path.join(__dirname, 'public'), { setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') });
pub.get(['/app.css', '/surf.css', '/dist/surf.js'], serveStatic);

require('./routes/auth')({ auth, gated });
require('./routes/reports')({ gated, pub, sb, sbUpsert });
require('./routes/images')({ SUPABASE_KEY, SUPABASE_URL, gated });
require('./routes/bingimages')({ gated });
require('./routes/wikiimage')({ gated });
// Static client assets (core.js, app.css, cards/*.js), behind the gate.
// no-cache (revalidate via ETag each load) so a deploy is never masked by a stale cached asset.
gated.use(serveStatic);

require('./routes/status')({ buildStatus, buildUsage: usage.buildUsage, claudeUsageRow: usage.claudeUsageRow, gated });

const { dirtyWorkoutDay } = require('./routes/widgets')({
  gated, nutritionCore, paceOf, pushDay, sbRange, scoreOf, timed, trainingCore,
});

const { dirtyHeatHistory } = require('./routes/heathistory')({
  HEAT_WEEKS, gated, maintenanceWithHistory, nutritionCore, paceOf, sb, sbRange, timed,
});

const { MUTE_HOLD, recomputeMute } = require('./routes/settings')({
  GROQ_API_KEY, SUPABASE_KEY, SUPABASE_URL, dirtySettings, gated, nutritionCore, putSetting, settingsAll,
});

const { CLIENT_NOW_RE, dirtyNutDay, feedChanged } = require('./routes/logging')({
  dirtyWorkoutDay, gated, produceTargets: settings.produceTargets, pushDay, sb, sbRange, sbWrite,
  surplusCal: settings.surplusCal, timed,
});

const { markLive, requestView } = require('./routes/voicemessages')({
  VOICE_RESET_SENTINEL, gated, sb, sbWrite, settingsAll, settingsCached: settings.cached,
});

require('./routes/workset')({ SUPABASE_URL, gated });
require('./routes/healthdata')({ SUPABASE_KEY, SUPABASE_URL, gated, sbWrite });

const { cleanSaid, markSeen, seenMsgIds, settleReply } = require('./routes/voice')({
  CLIENT_NOW_RE, GROQ_API_KEY, SUPABASE_KEY, SUPABASE_URL, VOICE_RESET_SENTINEL,
  dirtySettings, gated, noteRinger, pushVoice, putSetting, rowSigner, sb, sbWrite, settingsAll, watchBattery,
  // Called while a request is handled, by which time routes/sessions below exists.
  deliverDictation: (id, opts) => deliverDictation(id, opts),
});

const devices = createDevices({ apns, sb, sbWrite });
const { overdueCount, pushAll } = require('./routes/notify')({
  TV_TOKEN, auth, devices, etNowString, gated, lateMoment, sb, sbInsert,
});

const { syncBadge } = createBadge({ apns, devices, overdueCount });

const { EPOCH, convOfRow, ensureLog, liveLine, notifyAnswer, numbered, rowConv, rowReplied, seedLaunch, takeAgentEvents } = require('./routes/conversation')({
  cleanSaid, gated, pushAll, pushVoice, patiently, sb, sbUpsert, sbWrite, sessionClients, settingsAll,
});

const { agentLine, agentsOf } = require('./routes/agents')({
  EPOCH, convOfRow, ensureLog, gated, patiently, sb, sbUpsert, sessionClients, takeAgentEvents,
});

const phoneAlarms = createPhoneAlarms({ sb, devices, configured: () => apns.configured(), nowLocal: etNowString });
const { itemTitle } = require('./routes/lists')({
  DESK_STALE_S, broadcast, dirtyRows: cache.dirtyRows, etNowString, etStringAt, gated, lateMoment, overdueCount,
  phoneAlarms, pushLists, sb, sbWrite, settingsAll, syncBadge, timed,
});

const { TV_SIDEBAR_FONT, TV_SIDEBAR_WIDTH, tvInserted } = require('./routes/tv')({ PING, gated, putSetting, sb, sbUpsert, sbWrite, sessionClients });

const { MACHINE_NAME, deadLetter, deliverDictation, desk, followUpSession, machineAwake, openSession, orchMessage, pushSessions, sessionVerb, transferSession } = require('./routes/sessions')({
  rowSigner, DESK_STALE_S, EPOCH, SUPABASE_KEY, SUPABASE_URL, TV_SIDEBAR_FONT, TV_SIDEBAR_WIDTH, agentLine, agentsOf, cleanSaid, convOfRow, ensureLog, gated, liveLine,
  markSeen, numbered, putSetting, rowConv, sb, sbInsert, sbRange, sbWrite, seedLaunch, seenMsgIds, sessionClients, settingsAll,
  // Read on every build of the payload, by which time `prompts` below exists.
  pendingPrompt: (rowId) => prompts.pendingFor(rowId),
  openHandoff: (rowId) => handoffs.openFor(rowId),
  sessionTabs: (conv) => tabs.tabsFor(conv),
});

require('./routes/failures')({ followUpSession, gated, openSession, sb, sbWrite, sessionVerb, transferSession });
require('./routes/ci')({ MACHINE_NAME, SUPABASE_KEY, SUPABASE_URL, followUpSession, gated, openSession, pub, sb, sbWrite });
// The settings that decide whether the door may open are trusted only as the hub wrote them (lib/signedsetting.js).
const signedSettings = createSignedSettings({ signingKey: HUB_SIGNING_KEY, sb, putSetting,
  report: (msg) => ops.report(msg, { service: 'status-hub:switchbot' }) });
const { lanJoined, presenceEvent, doorEvent, doorCommandChanged, unlockFront } = require('./routes/switchbot')({ SUPABASE_KEY, SUPABASE_URL, gated, pub, sb, rowSigner, signedSettings });
const { lobbyRace, startRace } = require('./routes/lobby')({ SUPABASE_KEY, SUPABASE_URL, gated, pub, sb, signedSettings, rowSigner });
const { handlePin } = require('./routes/doorpin')({ SUPABASE_KEY, SUPABASE_URL, gated, pushAll, sb, startRace, unlockFront });
require('./routes/withings')({ SUPABASE_KEY, SUPABASE_URL, gated, pub, sb });
require('./routes/gmailpush')({ SUPABASE_KEY, SUPABASE_URL, handlePin, pub, sb });
require('./routes/icloudmail')({ SUPABASE_KEY, SUPABASE_URL, handlePin, sb });
require('./routes/elevator')({ gated, sb, sbWrite });
const { musicChanged, musicRequestDone } = require('./routes/music')({ gated, sb, sbWrite, sessionClients });
const { imageEditDone } = require('./routes/imageedit')({ SUPABASE_KEY, SUPABASE_URL, gated, sb, sbWrite });

const prompts = require('./routes/prompts')({ auth, gated, pushAll, pushSessions, sb });
const handoffs = require('./routes/handoffs')({ gated, pushAll, pushSessions, sb, sbInsert });
const screenshare = require('./routes/screenshare')({ gated, sb, sbInsert, sbWrite, rowSigner });
const tabs = require('./routes/tabs')({ auth, gated, pushSessions, sb, sbWrite });

require('./routes/streams')({ gated });

const jobs = createJobs({
  SUPABASE_KEY, SUPABASE_URL, alarmLog, apns, broadcast, dirtyRows: cache.dirtyRows, etNowString, itemTitle,
  pushAll, pushLists, ringerReport, sb, sbInsert, sbWrite, settingsAll, syncBadge,
});

const realtime = createRealtime({
  MUTE_HOLD, SUPABASE_KEY, SUPABASE_URL, auth, broadcast, dirtyDesk: cache.dirtyDesk,
  dirtyDue: jobs.dirtyDue, dirtyHeatHistory, dirtyNutDay, dirtyRows: cache.dirtyRows, dirtySettings, dirtySurfHist,
  dirtyWorkoutDay, markLive, notifyAnswer, onDeskCommand: desk.onCommand, pushDay, pushLists, pushSessions, pushSurfLive, pushVoice, recomputeMute,
  reportTick: jobs.reportTick, alarmsChanged: phoneAlarms.changed, handoffChanged: (row) => handoffs.changed(row), tabChanged: (row) => tabs.changed(row), screenChanged: (row) => screenshare.changed(row), requestView, sb, settleReply, surfAlarms, syncBadge, takeUsage: usage.take, tvInserted, feedChanged, lanJoined, presenceEvent, doorEvent, doorCommandChanged, lobbyRace,
  musicChanged, musicRequestDone, imageEditDone, orchMessage, rowReplied,
});

// A client that hangs up before its request body finishes arriving (a phone locking or losing signal
// mid-POST) makes the body parser fail with `request.aborted`. Nobody is left to answer and nothing
// was half-done, so it is counted as an occurrence; anything else goes on to `errorHandler`, which
// answers a 5xx and leaves its report to the hook (lib/httpfail.js), and passes a 4xx on to Express.
app.use((err, req, res, next) => {
  if (err && err.type === 'request.aborted') {
    console.warn(`[http] client aborted the request body\n${req.method} ${req.path}`);
    return;
  }
  next(err);
});
app.use(errorHandler());

const { warmFfmpeg } = require('./lib/ffwarm');
const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`status-hub on :${PORT}`);
  warmFfmpeg();
  realtime.start();
  // Time-based fields (pace drain, volume drop-off) change with the clock, not just on DB
  // edits — so re-push a fresh frame on a timer too. Push, not client polling; gated on
  // having connected clients so it's free when nobody's watching.
  setInterval(() => { if (sseClients.size) broadcast(); }, 30000);
});
livemic.attach(auth.upgradeRefusal);
upgrade.attach(server);
// A watch recording streams to /api/voice-live for as long as it runs, and a locked one can run for
// many minutes. Node's default is to drop any request whose body takes more than five minutes.
server.requestTimeout = 30 * 60 * 1000;

jobs.start();
