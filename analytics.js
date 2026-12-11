// FreeBgRemover — privacy-safe anonymous analytics.
//
// What is sent: an event name (page_view, remove_click, ...), the page
// path, a random visitor/session id made up in this browser, the
// referring site, UTM tags, and coarse device facts (phone/desktop,
// browser family, screen-size bucket, timezone, language).
// What is NEVER sent: images, file names, file contents, names, emails,
// IP-based location, or anything typed by the user. No cookies.
//
// Analytics must never break or slow the tool: every send is a
// fire-and-forget fetch with keepalive, all errors are swallowed, and
// nothing here is awaited by app.js. (navigator.sendBeacon cannot set
// the Supabase apikey/Authorization headers, so fetch+keepalive is the
// correct non-blocking transport here.)
(function () {
  'use strict';

  // ---- CONFIG: parent/deploy fills these two values -------------------
  // Supabase project URL and the public "anon" key. The anon key is safe
  // to publish: row-level security lets it INSERT events only — it cannot
  // read, change or delete anything (see ANALYTICS-SETUP.md).
  var CONFIG = {
    SUPABASE_URL: 'https://ynseuxkzzovcyjbnddrz.supabase.co',        // e.g. https://abcd1234.supabase.co
    SUPABASE_ANON_KEY: 'sb_publishable_7mZj0_I8Z4I5cUKU_MogrQ_ExTwAlTl',
    TABLE: 'fbr_events'
  };
  // ----------------------------------------------------------------------

  var enabled = CONFIG.SUPABASE_URL.indexOf('__') !== 0 &&
    CONFIG.SUPABASE_ANON_KEY.indexOf('__') !== 0 &&
    navigator.doNotTrack !== '1' && window.doNotTrack !== '1';

  function randomId() {
    try {
      if (crypto && crypto.randomUUID) return crypto.randomUUID();
    } catch (e) { /* fall through */ }
    return 'v-' + Date.now().toString(36) + '-' +
      Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 12);
  }

  function storedId(storage, key) {
    try {
      var v = storage.getItem(key);
      if (!v) { v = randomId(); storage.setItem(key, v); }
      return v;
    } catch (e) { return randomId(); } // private mode etc. — still works
  }

  var visitorId = storedId(window.localStorage, 'fbr_visitor_id');
  var sessionId = storedId(window.sessionStorage, 'fbr_session_id');

  function clip(s, n) { return s ? String(s).slice(0, n) : null; }

  // ---- source / attribution -------------------------------------------
  // Attribution is captured once per session (the landing page) and reused
  // for every event in that session, so "images made by people who came
  // from Google" is answerable even after they navigate inside the site.
  // NOTE: search engines do not put the typed query words in the referrer
  // (Google sends only its origin). Query words exist only in Google
  // Search Console — this tracker records engine + landing page.
  var ENGINES = [
    [/^([\w-]+\.)?google\./, 'Google'],
    [/^([\w-]+\.)?bing\.com$/, 'Bing'],
    [/^([\w-]+\.)?duckduckgo\.com$/, 'DuckDuckGo'],
    [/^([\w-]+\.)?yahoo\./, 'Yahoo'],
    [/^([\w-]+\.)?yandex\./, 'Yandex'],
    [/^([\w-]+\.)?baidu\.com$/, 'Baidu'],
    [/^([\w-]+\.)?ecosia\.org$/, 'Ecosia'],
    [/^([\w-]+\.)?brave\.com$/, 'Brave Search'],
    [/^([\w-]+\.)?startpage\.com$/, 'Startpage']
  ];
  var KNOWN_SITES = [
    [/alternativeto\.net$/, 'AlternativeTo'],
    [/futuretools\.io$/, 'Future Tools'],
    [/saashub\.com$/, 'SaaSHub'],
    [/producthunt\.com$/, 'Product Hunt'],
    [/reddit\.com$/, 'Reddit'],
    [/youtube\.com$|youtu\.be$/, 'YouTube'],
    [/facebook\.com$|fb\.com$/, 'Facebook'],
    [/instagram\.com$/, 'Instagram'],
    [/tiktok\.com$/, 'TikTok'],
    [/twitter\.com$|^x\.com$/, 'X'],
    [/github\.com$/, 'GitHub'],
    [/chatgpt\.com$|openai\.com$/, 'ChatGPT'],
    [/perplexity\.ai$/, 'Perplexity']
  ];

  function classify(referrer) {
    if (!referrer) return { source: 'Direct', search_engine: null, referrer_host: null };
    var host;
    try { host = new URL(referrer).hostname.toLowerCase(); }
    catch (e) { return { source: 'Direct', search_engine: null, referrer_host: null }; }
    if (host === location.hostname.toLowerCase()) {
      return { source: 'Direct', search_engine: null, referrer_host: host };
    }
    var i;
    for (i = 0; i < ENGINES.length; i++) {
      if (ENGINES[i][0].test(host)) {
        return { source: ENGINES[i][1], search_engine: ENGINES[i][1], referrer_host: host };
      }
    }
    for (i = 0; i < KNOWN_SITES.length; i++) {
      if (KNOWN_SITES[i][0].test(host)) {
        return { source: KNOWN_SITES[i][1], search_engine: null, referrer_host: host };
      }
    }
    return { source: host.replace(/^www\./, ''), search_engine: null, referrer_host: host };
  }

  function attribution() {
    try {
      var saved = window.sessionStorage.getItem('fbr_attribution');
      if (saved) return JSON.parse(saved);
    } catch (e) { /* recompute */ }
    var q = new URLSearchParams(location.search);
    var c = classify(document.referrer || '');
    var a = {
      referrer: clip(document.referrer, 500),
      referrer_host: c.referrer_host,
      source: clip(q.get('utm_source'), 80) || c.source,
      search_engine: c.search_engine,
      utm_source: clip(q.get('utm_source'), 80),
      utm_medium: clip(q.get('utm_medium'), 80),
      utm_campaign: clip(q.get('utm_campaign'), 80),
      landing_page: location.pathname
    };
    try { window.sessionStorage.setItem('fbr_attribution', JSON.stringify(a)); } catch (e) {}
    return a;
  }

  // ---- coarse device facts (no fingerprinting) -------------------------
  function deviceFacts() {
    var ua = navigator.userAgent || '';
    var w = Math.min(window.screen ? window.screen.width : 0, window.innerWidth || 1e9);
    var touch = navigator.maxTouchPoints > 0;
    var device = /iPad|Tablet/i.test(ua) || (touch && w >= 768 && w < 1024) ? 'tablet'
      : (/Mobi|Android|iPhone/i.test(ua) || w < 768) ? 'mobile' : 'desktop';
    var browser = /Edg\//.test(ua) ? 'Edge'
      : /OPR\/|Opera/.test(ua) ? 'Opera'
      : /SamsungBrowser/.test(ua) ? 'Samsung Internet'
      : /Firefox\//.test(ua) ? 'Firefox'
      : /Chrome\/|Chromium\//.test(ua) ? 'Chrome'
      : /Safari\//.test(ua) ? 'Safari' : 'Other';
    var os = /Android/.test(ua) ? 'Android'
      : /iPhone|iPad|iOS/.test(ua) ? 'iOS'
      : /Windows/.test(ua) ? 'Windows'
      : /Mac OS X|Macintosh/.test(ua) ? 'macOS'
      : /Linux/.test(ua) ? 'Linux' : 'Other';
    var bucket = w < 480 ? '<480' : w < 768 ? '480-767' : w < 1024 ? '768-1023'
      : w < 1440 ? '1024-1439' : '1440+';
    var tz = null;
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch (e) {}
    return {
      device_type: device, browser: browser, os: os, screen_bucket: bucket,
      timezone: clip(tz, 60), language: clip(navigator.language, 20)
    };
  }

  var attr = attribution();
  var facts = deviceFacts();

  function buildPayload(eventType, meta) {
    var cleanMeta = {};
    if (meta) {
      Object.keys(meta).slice(0, 12).forEach(function (k) {
        var v = meta[k];
        if (typeof v === 'number' && isFinite(v)) cleanMeta[k] = Math.round(v * 100) / 100;
        else if (typeof v === 'boolean') cleanMeta[k] = v;
        else if (typeof v === 'string') cleanMeta[k] = v.slice(0, 80);
      });
    }
    return {
      event_type: eventType,
      visitor_id: visitorId,
      session_id: sessionId,
      page: location.pathname,
      landing_page: attr.landing_page,
      referrer: attr.referrer,
      referrer_host: attr.referrer_host,
      source: attr.source,
      search_engine: attr.search_engine,
      utm_source: attr.utm_source,
      utm_medium: attr.utm_medium,
      utm_campaign: attr.utm_campaign,
      device_type: facts.device_type,
      browser: facts.browser,
      os: facts.os,
      screen_bucket: facts.screen_bucket,
      timezone: facts.timezone,
      language: facts.language,
      meta: cleanMeta
      // created_at is set by the database (server clock, not phone clock)
    };
  }

  function track(eventType, meta) {
    try {
      if (!enabled || !eventType) return;
      fetch(CONFIG.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/' + CONFIG.TABLE, {
        method: 'POST',
        keepalive: true,
        headers: {
          'apikey': CONFIG.SUPABASE_ANON_KEY,
          'Authorization': 'Bearer ' + CONFIG.SUPABASE_ANON_KEY,
          'Content-Type': 'application/json',
          'Prefer': 'return=minimal'
        },
        body: JSON.stringify(buildPayload(eventType, meta))
      }).catch(function () { /* analytics never surfaces an error */ });
    } catch (e) { /* never break the tool */ }
  }

  // Exposed for app.js (and for local payload tests).
  window.FBRAnalytics = { track: track, _buildPayload: buildPayload, _classify: classify, _enabled: enabled };

  track('page_view');
})();
