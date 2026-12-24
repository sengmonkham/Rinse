// RINSE - Background Service Worker

// On-device image detector (public/ai-image-detector.js): AI watermark and
// provenance markers in the file bytes, plus the ported pixel classifier. It
// is loaded here for the marker scan, and in the content script for pixel
// scoring. In Chrome's service worker it comes in through importScripts; in
// Firefox the manifest background scripts list loads it first.
try {
  if (typeof importScripts === "function") importScripts("ai-image-detector.js");
} catch (e) { /* loaded by the manifest instead */ }

function localImageDetector() {
  return typeof RINSE_LOCAL_AI_IMAGE !== "undefined" ? RINSE_LOCAL_AI_IMAGE : null;
}

function bytesToBase64(bytes) {
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

// Download the bytes the page is already showing. Extension fetches are not
// subject to the page's CORS rules, so hotlink-protected CDNs work here.
function fetchImageBytes(url) {
  return fetch(url)
    .then((res) => (res.ok ? res.blob() : null))
    .then(async (blob) => {
      if (!blob || blob.size > 16 * 1024 * 1024) return null;
      const mime = blob.type && blob.type.startsWith("image/") ? blob.type : "image/png";
      return { bytes: new Uint8Array(await blob.arrayBuffer()), mime };
    })
    .catch(() => null);
}

// Returns { dataUrl, marker } or null. marker.hit means the file itself says an
// AI tool made it (C2PA trainedAlgorithmicMedia, SynthID, generator name in
// XMP/EXIF) - that is proof, not a guess.
function relayImage(url) {
  return fetchImageBytes(url).then((got) => {
    if (!got) return null;
    return {
      dataUrl: `data:${got.mime};base64,${bytesToBase64(got.bytes)}`,
      marker: scanImageMarkers(got.bytes)
    };
  });
}

function scanImageMarkers(bytes) {
  const detector = localImageDetector();
  if (!detector || !bytes || !bytes.length) return { hit: false };
  try {
    return detector.scanMarkers(bytes);
  } catch (e) {
    return { hit: false };
  }
}

// A watermark marker in the file is a finished verdict: report it without
// spending a metered backend scan.
function markerVerdictResponse(marker, url) {
  return {
    status: "success",
    found: true,
    score: 99,
    tier: "synthetic",
    confidence: 99,
    reasons: [marker.reason || `AI watermark marker found (${marker.provider || "generator"}).`],
    provider: marker.provider,
    providerBlocked: true,
    onDevice: true,
    url: url
  };
}

// Backend targets. "deployed" is the hosted Hugging Face Space; "local" is the
// developer server on this machine. Settings/popup store the user's choice.
const DEPLOYED_API_URL = "https://senkmonkham-rinse-detector.hf.space";
// A second hosted Space (same code, own API key) can be set in Settings
// (settings.apiUrl2 / settings.apiKey2). Scans then spread over both and one
// Space being asleep or down does not stop scans.
const LOCAL_API_URL = "http://localhost:5001";
// Second hosted Space, built in. Scans spread over both Spaces once its key
// is entered in Settings (settings.apiKey2); no URL to type.
const SECOND_API_URL = "https://senkmonkham-rinse-detector-2.hf.space";
// The RINSE web app. Every cloud scan goes through it with the signed-in
// user's extension token, so plan allowances and usage are counted in one
// place. Local metadata checks never call it and cost nothing.
const WEB_APP_URL = "https://app.getrinse.tech";

// The extension always signs in on the real RINSE website. Local development
// servers are not used unless a developer explicitly types one.
function defaultWebAppUrl() {
  return WEB_APP_URL;
}

// --- Deployed-backend keep-alive -------------------------------------------
// Hugging Face Spaces sleep after a few minutes without traffic. A periodic
// /health ping on a Chrome alarm keeps the Space warm even when no tab is being
// scanned and the popup is closed (alarms wake the service worker).
const KEEPALIVE_ALARM = "rinseBackendKeepAlive";
const KEEPALIVE_PERIOD_MINUTES = 3;

function deployedHealthUrl(settings) {
  let base = String((settings && settings.apiUrl) || "").trim();
  base = base.replace(/\/predict(\/.*)?$/, "").replace(/\/+$/, "");
  // A loopback or empty URL is not something that can sleep — ping the Space.
  if (!base || base === LOCAL_API_URL || /localhost|127\.0\.0\.1/.test(base)) {
    base = DEPLOYED_API_URL;
  }
  return `${base}/health`;
}

function ensureKeepAliveAlarm() {
  chrome.alarms.get(KEEPALIVE_ALARM, (alarm) => {
    if (!alarm) {
      chrome.alarms.create(KEEPALIVE_ALARM, {
        delayInMinutes: 1,
        periodInMinutes: KEEPALIVE_PERIOD_MINUTES
      });
    }
  });
}

function pingDeployedBackend() {
  chrome.storage.local.get(["settings"], (result) => {
    const settings = result.settings || {};
    // Keep every configured Space awake, not just the active one.
    const urls = new Set();
    if (resolveBackendBaseUrl(settings) !== LOCAL_API_URL) {
      backendTargets(settings).forEach((t) => urls.add(t.base));
    }
    urls.add(new URL(deployedHealthUrl(settings)).origin);
    urls.forEach((base) => {
      const url = `${base}/health`;
      fetch(url, { method: "GET", cache: "no-store" })
        .then((res) => console.log(`RINSE keep-alive: ${url} -> HTTP ${res.status}`))
        .catch((err) => console.warn(`RINSE keep-alive failed: ${url} (${err.message})`));
    });
  });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) pingDeployedBackend();
});
chrome.runtime.onInstalled.addListener(ensureKeepAliveAlarm);
chrome.runtime.onStartup.addListener(ensureKeepAliveAlarm);
ensureKeepAliveAlarm();

// Initialize state and listeners
chrome.runtime.onInstalled.addListener(() => {
  console.log("RINSE (Remove Inauthentic Noise) extension installed.");
  
  // Set default settings if not already set
  chrome.storage.local.get(["settings", "subscriptionState"], (result) => {
    if (!result.settings) {
      chrome.storage.local.set({
        settings: {
          enableTextScan: true,
          enableImageScan: true,
          enableVideoScan: true,
          sensitivity: 50, // 0 to 100
          showInlineBadges: true,
          autoImageOverlays: false,
          showVibecodedAlert: false,
          rescanShortcut: "Alt+Shift+R",
          apiMode: "cloud", // "local" (offline heuristics) or "cloud" (backend)
          apiTarget: "deployed", // "deployed" (hosted Space) or "local" (localhost:5001)
          apiUrl: DEPLOYED_API_URL,
          apiKey: "",
          // Optional second Space for load balancing / failover.
          apiUrl2: SECOND_API_URL,
          apiKey2: "",
          webAppUrl: defaultWebAppUrl(),
          authToken: ""
        },
        scanHistory: [],
        devStats: {
          totalScans: 0,
          totalTextFlags: 0,
          totalImageFlags: 0,
          totalVideoFlags: 0,
          totalScoreSum: 0,
          lastScanAt: null,
          lastScanUrl: ""
        }
      });
    }

    // Older installs may have no web app URL or a localhost dev URL. The
    // extension now always signs in on the real RINSE website.
    if (result.settings) {
      const storedUrl = String(result.settings.webAppUrl || "").trim();
      const isLocal = /localhost|127\.0\.0\.1/i.test(storedUrl);
      if (!storedUrl || isLocal) {
        chrome.storage.local.set({
          settings: { ...result.settings, webAppUrl: WEB_APP_URL }
        });
      }
    }

    if (!result.subscriptionState) {
      chrome.storage.local.set({
        subscriptionState: {
          isPaying: false,
          plan: "free",
          status: "inactive",
          expiresAt: null,
          licenseKey: null,
          lastChecked: null
        }
      });
    }
  });

  // Schedule periodic subscription status check (every 6 hours)
  chrome.alarms.create("checkSubscription", { periodInMinutes: 360 });

  // Initial subscription check
  checkSubscriptionStatus();

  // Create context menu entries
  chrome.contextMenus.create({
    id: "rinseScanSelectedText",
    title: "Scan selection for AI patterns",
    contexts: ["selection"]
  });

  chrome.contextMenus.create({
    id: "rinseScanSelectedImage",
    title: "Scan image for AI markers",
    contexts: ["image"]
  });

  chrome.contextMenus.create({
    id: "rinseToggleHideAI",
    title: "Hide AI Generated Content",
    contexts: ["page"]
  });
});

// Periodic alarm listener
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "checkSubscription") {
    checkSubscriptionStatus();
  }
});

// Extension startup listener
chrome.runtime.onStartup.addListener(() => {
  checkSubscriptionStatus();
});

// Update context menu title to reflect current tab's hide state when the user switches tabs
chrome.tabs.onActivated.addListener((activeInfo) => {
  const storageKey = `hideAI_${activeInfo.tabId}`;
  chrome.storage.local.get([storageKey], (result) => {
    const isHidden = Boolean(result[storageKey]);
    chrome.contextMenus.update("rinseToggleHideAI", {
      title: isHidden ? "Show AI Generated Content" : "Hide AI Generated Content"
    });
  });
});

// Resolve the backend base URL from settings. The user picks where verdicts
// come from: the deployed Hugging Face Space ("deployed", the default) or the
// dev server on this machine ("local"). settings.apiUrl holds the deployed
// Space URL so it stays editable; the local URL is fixed. The health probe
// always lives at {base}/health.
function resolveBackendBaseUrl(settings) {
  settings = settings || {};
  // Legacy settings saved before apiTarget existed: honour a loopback apiUrl.
  const target =
    settings.apiTarget === "local" ||
    (!settings.apiTarget && /localhost|127\.0\.0\.1/.test(settings.apiUrl || ""))
      ? "local"
      : "deployed";
  const fallback = target === "local" ? LOCAL_API_URL : DEPLOYED_API_URL;
  let base = (target === "local" ? LOCAL_API_URL : (settings.apiUrl || DEPLOYED_API_URL)).trim();
  base = base.replace(/\/predict(\/.*)?$/, ""); // strip /predict or /predict/... suffixes
  base = base.replace(/\/+$/, "");
  return base || fallback;
}

// --- Backend pool: round-robin load balancing + failover -------------------
// The extension keeps an ordered list of backends. Each scan starts at the next
// one in the list (round-robin) and moves to the next backend when a request
// fails or times out, so a sleeping Space never blocks a scan.
let backendCursor = 0;

function normalizeBackendBase(url) {
  let base = String(url || "").trim();
  base = base.replace(/\/predict(\/.*)?$/, "");
  base = base.replace(/\/+$/, "");
  return base;
}

// Backends usable for scans. "local" mode has exactly one. Deployed mode
// always has the primary Space; the second Space joins when settings.apiUrl2
// is set (Settings shows the URL to paste).
function backendTargets(settings) {
  settings = settings || {};
  if (resolveBackendBaseUrl(settings) === LOCAL_API_URL) {
    return [{ base: LOCAL_API_URL, key: settings.apiKey || "" }];
  }
  const list = [];
  const add = (url, key) => {
    const base = normalizeBackendBase(url);
    if (!base) return;
    if (list.some((t) => t.base === base)) return;
    list.push({ base, key: String(key || "").trim() });
  };
  add(settings.apiUrl || DEPLOYED_API_URL, settings.apiKey);
  // The second Space is read-only without its key, so it only joins the pool
  // when a key was entered (a loopback server may stay open).
  const secondBase = normalizeBackendBase(settings.apiUrl2 || SECOND_API_URL);
  if (secondBase && (settings.apiKey2 || /localhost|127\.0\.0\.1/.test(secondBase))) {
    add(secondBase, settings.apiKey2);
  }
  return list.length ? list : [{ base: DEPLOYED_API_URL, key: settings.apiKey || "" }];
}

// Rotate the start position so consecutive scans alternate between backends.
function backendOrder(settings) {
  const targets = backendTargets(settings);
  const start = backendCursor++ % targets.length;
  return targets.slice(start).concat(targets.slice(0, start));
}

// POST a JSON payload to the detector, trying each backend in turn. Resolves
// with the parsed verdict from the first backend that answers; rejects with the
// last error when every backend failed.
function postToBackend(settings, path, payload, timeoutMs = 150000) {
  const targets = backendOrder(settings);
  return new Promise((resolve, reject) => {
    const tryAt = (i, lastErr) => {
      if (i >= targets.length) {
        reject(lastErr || new Error("All detection backends failed."));
        return;
      }
      const target = targets[i];
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      fetch(`${target.base}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(target.key ? { "Authorization": `Bearer ${target.key}` } : {})
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      })
        .then(async (res) => {
          clearTimeout(timer);
          if (!res.ok) {
            let msg = `Server returned HTTP ${res.status}.`;
            try {
              const j = await res.json();
              if (j && j.error) msg = j.error + (j.hint ? ` (${j.hint})` : "");
            } catch { /* non-JSON error body */ }
            throw new Error(msg);
          }
          return res.json();
        })
        .then(resolve)
        .catch((err) => {
          clearTimeout(timer);
          const reason = err && err.name === "AbortError" ? "timeout" : (err && err.message) || "request failed";
          console.warn(`RINSE backend ${target.base} failed (${reason}); trying the next backend.`);
          tryAt(i + 1, new Error(reason));
        });
    };
    tryAt(0, null);
  });
}

// Direct Hugging Face Space route for on-demand (Alt + pointer) image/video
// scans. This never goes through the RINSE website and never uses the local
// developer server.
function hfBaseUrl(settings) {
  const raw = String((settings && settings.apiUrl) || "").trim();
  const cleaned = normalizeBackendBase(raw);
  if (cleaned && !/localhost|127\.0\.0\.1/.test(cleaned)) return cleaned;
  return DEPLOYED_API_URL;
}

function postToHfDirect(settings, path, payload, timeoutMs = 150000) {
  const direct = { ...(settings || {}), apiTarget: "deployed", apiUrl: hfBaseUrl(settings) };
  return postToBackend(direct, path, payload, timeoutMs);
}

// POST one scan to the RINSE web app. The web app authenticates the signed-in
// user, enforces the plan allowance, meters the scan, and calls the detector.
// Local metadata triage in content.js never reaches this function, so it is
// never counted.
let quotaBlockedUntil = 0;
let quotaBlockedMessage = "";

// Scan through the real website's signed-in session. An open website tab runs
// the same-origin request; the web app checks the plan and meters the scan.
function postScanViaWebSession(settings, mode, payload, timeoutMs = 180000) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.get(["extensionAuth"], (result) => {
      const auth = result.extensionAuth || {};
      if (!auth.viaSession || !auth.signedIn) {
        const err = new Error("Sign in to RINSE to scan.");
        err.unauthorized = true;
        reject(err);
        return;
      }
      if (!authIsPaying(auth)) {
        const err = new Error("RINSE scanning needs a paid plan. Upgrade your account to continue.");
        err.quota = true;
        reject(err);
        return;
      }
      if (Date.now() < quotaBlockedUntil) {
        const err = new Error(quotaBlockedMessage || "Your RINSE plan allowance is used up.");
        err.quota = true;
        reject(err);
        return;
      }
      findOrOpenWebAppTab(settings).then((tab) => {
        if (!tab || !tab.id) {
          reject(new Error("Open the RINSE sign-in page and sign in again."));
          return;
        }
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new Error("The RINSE website did not answer in time."));
        }, timeoutMs);
        const finish = (fn, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          fn(value);
        };
        sendToTab(tab.id, { action: "webScan", body: { mode, ...payload } }, 0).then(({ response, error }) => {
          if (error || !response) {
            finish(reject, new Error("Open the RINSE sign-in page and sign in to scan."));
            return;
          }
          const status = response.status;
          const data = response.data || null;
          if (response.ok) {
            quotaBlockedUntil = 0;
            if (data && data.usage) rememberScanUsage(data.usage);
            finish(resolve, data);
            return;
          }
          if (status === 401) {
            clearExtensionAuth();
            const err = new Error("Sign in to RINSE to scan.");
            err.unauthorized = true;
            finish(reject, err);
            return;
          }
          if (data && data.used !== undefined && data.limit !== undefined) {
            rememberScanUsage(data);
          }
          const err = new Error((data && data.error) || `Scan failed (HTTP ${status}).`);
          err.quota = Boolean(data && (data.code === "quota_exceeded" || data.code === "plan_required" || data.code === "paywall_required"));
          err.status = status;
          if (err.quota) {
            quotaBlockedUntil = Date.now() + 10 * 60_000;
            quotaBlockedMessage = err.message;
          }
          finish(reject, err);
        });
      }).catch((err) => reject(err));
    });
  });
}

function postScanViaWeb(settings, mode, payload, timeoutMs = 180000) {
  const token = extensionToken(settings);
  if (!token) {
    return postScanViaWebSession(settings, mode, payload, timeoutMs);
  }
  // The plan is exhausted: do not hammer the web app with more requests for
  // the rest of this page scan. Allowances reset on their own period, so the
  // block is short and re-checked.
  if (Date.now() < quotaBlockedUntil) {
    const err = new Error(quotaBlockedMessage || "Your RINSE plan allowance is used up.");
    err.quota = true;
    return Promise.reject(err);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(`${webAppBase(settings)}/api/v1/extension/scan`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({ mode, ...payload }),
    signal: controller.signal,
    cache: "no-store"
  })
    .then(async (res) => {
      clearTimeout(timer);
      let data = null;
      try { data = await res.json(); } catch { /* non-JSON error body */ }
      if (res.ok) {
        quotaBlockedUntil = 0;
        if (data && data.usage) rememberScanUsage(data.usage);
        return data;
      }
      if (res.status === 401) {
        clearExtensionAuth();
        const err = new Error("Sign in to RINSE to scan.");
        err.unauthorized = true;
        throw err;
      }
      if (data && data.used !== undefined && data.limit !== undefined) {
        rememberScanUsage(data);
      }
      const err = new Error((data && data.error) || `Scan failed (HTTP ${res.status}).`);
      err.quota = Boolean(data && (data.code === "quota_exceeded" || data.code === "plan_required"));
      err.status = res.status;
      if (err.quota) {
        quotaBlockedUntil = Date.now() + 10 * 60_000;
        quotaBlockedMessage = err.message;
      }
      throw err;
    })
    .catch((err) => {
      clearTimeout(timer);
      throw err;
    });
}

// Cache the last allowance the web app reported, so the popup can show how
// many scans are left without another request.
function rememberScanUsage(usage) {
  if (!usage) return;
  chrome.storage.local.set({ scanQuota: { ...usage, updatedAt: Date.now() } });
}

// Normalize a detector verdict (from the web app or the local server) into the
// shape the content script expects.
function verdictResponse(data, url) {
  const verdict = (data && data.verdict) || data;
  if (!verdict || typeof verdict.score !== "number") {
    throw new Error("Backend returned an invalid verdict.");
  }
  return {
    status: "success",
    found: true,
    score: verdict.score,
    tier: verdict.tier,
    confidence: verdict.confidence,
    reasons: verdict.reasons || ["Analyzed via the cloud forensic ensemble."],
    pwtf_metrics: verdict.pwtf_metrics,
    url: url
  };
}

// Map the image payload the detector accepts onto the web app's field names.
function imageScanPayload(payload) {
  const out = {};
  if (payload.image_url) out.imageUrl = payload.image_url;
  if (payload.image_base64) out.imageBase64 = payload.image_base64;
  if (payload.alt_text) out.altText = payload.alt_text;
  if (payload.page_title) out.pageTitle = payload.page_title;
  if (payload.page_url) out.pageUrl = payload.page_url;
  if (payload.page_context) out.pageContext = payload.page_context;
  return out;
}

// Ping one backend's /health endpoint, measure latency, and return the status
// object. Never throws — an unreachable host is a valid "not connected" answer.
function probeBackend(base, callback) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  const startedAt = performance.now();

  fetch(`${base}/health`, { method: "GET", signal: controller.signal })
    .then(async (res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    })
    .then((data) => {
      clearTimeout(timeout);
      callback({
        connected: true,
        url: base,
        latencyMs: Math.round(performance.now() - startedAt),
        server: data,
        error: null,
        checkedAt: Date.now()
      });
    })
    .catch((err) => {
      clearTimeout(timeout);
      callback({
        connected: false,
        url: base,
        latencyMs: null,
        server: null,
        error: err.name === "AbortError" ? "timeout" : err.message,
        checkedAt: Date.now()
      });
    });
}

// Probe the active backend (stored as backendStatus), plus the deployed HF Space
// (deployedBackendStatus) and the local dev server (localBackendStatus), so the
// popup can show "HF backend: Connected" and "Local: Not connected" side by
// side regardless of which target is selected.
function checkBackendHealth(sendResponse) {
  chrome.storage.local.get(["settings"], (result) => {
    const settings = result.settings || {};
    const activeBase = resolveBackendBaseUrl(settings);

    // The deployed Space URL stays editable, so keep it handy even when the
    // local server is the active target.
    const deployedBase = (() => {
      if (activeBase !== LOCAL_API_URL) return activeBase;
      let base = (settings.apiUrl || DEPLOYED_API_URL).trim();
      base = base.replace(/\/predict(\/.*)?$/, "").replace(/\/+$/, "");
      return !base || base === LOCAL_API_URL ? DEPLOYED_API_URL : base;
    })();

    const statuses = {};
    const probes = [];

    // Active target (drives scan routing).
    probes.push([activeBase, (status) => { statuses.backendStatus = status; }]);

    // Deployed HF Space — always its own line in the popup.
    if (deployedBase !== activeBase) {
      probes.push([deployedBase, (status) => { statuses.deployedBackendStatus = status; }]);
    }

    // Local dev server — always its own line in the popup.
    if (activeBase !== LOCAL_API_URL) {
      probes.push([LOCAL_API_URL, (status) => { statuses.localBackendStatus = status; }]);
    }

    let remaining = probes.length;
    const done = () => {
      if (--remaining > 0) return;
      // Clone the active target's result onto its own-line field.
      if (deployedBase === activeBase) statuses.deployedBackendStatus = statuses.backendStatus;
      if (activeBase === LOCAL_API_URL) statuses.localBackendStatus = statuses.backendStatus;
      chrome.storage.local.set(statuses, () => {
        console.log("RINSE backend health:", statuses);
        if (sendResponse) sendResponse({ status: "success", data: statuses.backendStatus });
      });
    };

    probes.forEach(([base, assign]) => {
      probeBackend(base, (status) => {
        assign(status);
        done();
      });
    });
  });
}

// Resolve whether the backend is currently reachable. Uses the cached /health
// result when it is fresh (< 30s old); otherwise re-probes. Every analysis
// request is gated on this so an unreachable backend is reported honestly
// ("not connected") instead of silently falling back to local scanning.
function ensureBackendConnected(callback) {
  chrome.storage.local.get(["backendStatus"], (result) => {
    const cached = result.backendStatus;
    if (cached && cached.checkedAt && (Date.now() - cached.checkedAt) < 30000) {
      callback({ connected: Boolean(cached.connected), server: cached.server, error: cached.error || null });
      return;
    }
    checkBackendHealth((res) => {
      const status = res && res.data ? res.data : null;
      callback({
        connected: Boolean(status && status.connected),
        server: status ? status.server : null,
        error: status ? status.error : "health check failed"
      });
    });
  });
}

// Reachability gate for scans: true when ANY configured backend answers (or
// one answered within the last 30s). A down primary with a live second Space
// must not block the scan.
function ensureAnyBackendConnected(settings, callback) {
  // Cloud scans go through the RINSE web app, which owns the detector; the
  // gate is a signed-in account on a paid plan.
  if (resolveBackendBaseUrl(settings) !== LOCAL_API_URL) {
    if (extensionToken(settings)) {
      callback({ connected: true, server: null, error: null });
      return;
    }
    chrome.storage.local.get(["extensionAuth"], (result) => {
      const auth = result.extensionAuth || {};
      if (!auth.viaSession || !auth.signedIn) {
        callback({ connected: false, server: null, error: "sign-in required" });
        return;
      }
      if (!authIsPaying(auth)) {
        callback({ connected: false, server: null, error: "paid plan required" });
        return;
      }
      callback({ connected: true, server: null, error: null });
    });
    return;
  }
  chrome.storage.local.get(["backendStatus"], (result) => {
    const cached = result.backendStatus;
    if (cached && cached.checkedAt && Date.now() - cached.checkedAt < 30000 && cached.connected) {
      callback({ connected: true, server: cached.server || null, error: null });
      return;
    }
    const targets = backendTargets(settings);
    let i = 0;
    const next = () => {
      if (i >= targets.length) {
        callback({ connected: false, server: null, error: "no detection backend answered" });
        return;
      }
      const target = targets[i++];
      probeBackend(target.base, (status) => {
        if (status.connected) {
          chrome.storage.local.set({ backendStatus: status });
          callback({ connected: true, server: status.server, error: null });
          return;
        }
        next();
      });
    };
    next();
  });
}

// Base URL of the RINSE web app (no trailing slash). A saved localhost dev
// URL is ignored so sign-in and scans always go to the real product site.
function webAppBase(settings) {
  const raw = String((settings && settings.webAppUrl) || defaultWebAppUrl()).trim();
  if (!raw || /localhost|127\.0\.0\.1/i.test(raw)) return WEB_APP_URL;
  return raw.replace(/\/+$/, "");
}

// Any plan other than "free" is a paying plan. The account endpoints report
// is_paying for Pro only, so the plan name is the reliable field.
function planIsPaying(plan, data) {
  const name = String(plan || "free").trim().toLowerCase();
  if (name && name !== "free") return true;
  return Boolean(
    data &&
      (data.is_paying === true ||
        data.isPaying === true ||
        (data.subscription && data.subscription.active === true))
  );
}

function authIsPaying(auth) {
  if (!auth) return false;
  const plan = String(auth.plan || "free").trim().toLowerCase();
  return Boolean(auth.isPaying === true || (plan && plan !== "free"));
}

// The signed-in user's extension token, minted by the web app after the user
// signs in there. Empty means "not connected".
function extensionToken(settings) {
  return String((settings && settings.authToken) || "").trim();
}

// Find an open RINSE website tab, or open a quiet one on the real site. A
// same-origin page there can call the web app's session routes with the
// browser's normal cookies.
function findWebAppTab(settings) {
  return new Promise((resolve) => {
    const base = webAppBase(settings);
    chrome.tabs.query({}, (tabs) => {
      const hit = (tabs || []).find(
        (t) => t && t.id && t.url && (t.url === base || t.url.startsWith(base + "/"))
      );
      resolve(hit || null);
    });
  });
}

function findOrOpenWebAppTab(settings) {
  return findWebAppTab(settings).then((hit) => {
    if (hit) return hit;
    return new Promise((resolve) => {
      const base = webAppBase(settings);
      chrome.tabs.create({ url: `${base}/account`, active: false }, (tab) => {
        if (!tab || !tab.id) {
          resolve(null);
          return;
        }
        setTimeout(() => resolve(tab), 1200);
      });
    });
  });
}

// Tell every open tab that the account state changed so the content script can
// stop (or resume) scanning without a page reload.
function broadcastAuthChanged(auth) {
  chrome.tabs.query({}, (tabs) => {
    for (const tab of tabs) {
      if (tab.id) {
        chrome.tabs.sendMessage(tab.id, { action: "authChanged", auth }).catch(() => {});
      }
    }
  });
}

function freeSubscriptionState() {
  return {
    isPaying: false,
    plan: "free",
    status: "inactive",
    expiresAt: null,
    licenseKey: null,
    lastChecked: Date.now()
  };
}

// Drop the stored token and mark the extension signed out.
function clearExtensionAuth(sendResponse) {
  chrome.storage.local.get(["settings"], (result) => {
    const settings = { ...(result.settings || {}), authToken: "" };
    const auth = {
      signedIn: false,
      email: "",
      name: "",
      plan: "free",
      isPaying: false,
      usage: null,
      viaSession: false,
      error: "Sign in to RINSE to use the extension.",
      checkedAt: Date.now()
    };
    chrome.storage.local.set(
      { settings, subscriptionState: freeSubscriptionState(), extensionAuth: auth },
      () => {
        broadcastAuthChanged(auth);
        if (sendResponse) sendResponse({ status: "unauthorized", data: freeSubscriptionState(), auth });
      }
    );
  });
}

// Refresh the signed-in website session through a RINSE website tab. When no
// website tab is open, one is opened quietly for the check and closed again
// right after, so a stale cached plan can still refresh. Returns the stored
// account when the check cannot run.
function refreshWebSessionViaTab(settings, sendResponse) {
  const fallback = () => {
    chrome.storage.local.get(["extensionAuth", "subscriptionState"], (stored) => {
      const auth = stored.extensionAuth || {
        signedIn: false,
        email: "",
        name: "",
        plan: "free",
        isPaying: false,
        usage: null,
        viaSession: false,
        error: null,
        checkedAt: Date.now()
      };
      if (sendResponse) {
        sendResponse({
          status: "success",
          data: stored.subscriptionState || freeSubscriptionState(),
          auth,
          unauthenticated: !auth.signedIn
        });
      }
    });
  };
  findWebAppTab(settings).then((existing) => {
    if (existing && existing.id) return { tab: existing, created: false };
    return findOrOpenWebAppTab(settings).then((tab) => ({ tab, created: true }));
  }).then(({ tab, created }) => {
    const closeCreated = () => {
      if (created && tab && tab.id) {
        try { chrome.tabs.remove(tab.id); } catch (e) { /* tab already closed */ }
      }
    };
    if (!tab || !tab.id) {
      fallback();
      return;
    }
    sendToTab(tab.id, { action: "webFetchAccount" }, 0).then(({ response, error }) => {
      closeCreated();
      if (error || !response || response.status !== "success" || !response.data) {
        fallback();
        return;
      }
      const data = response.data;
      if (!data.signedIn) {
        const auth = {
          signedIn: false,
          email: "",
          name: "",
          plan: "free",
          isPaying: false,
          usage: null,
          viaSession: false,
          error: null,
          checkedAt: Date.now()
        };
        chrome.storage.local.set(
          { subscriptionState: freeSubscriptionState(), extensionAuth: auth },
          () => {
            broadcastAuthChanged(auth);
            if (sendResponse) sendResponse({ status: "success", data: freeSubscriptionState(), auth, unauthenticated: true });
          }
        );
        return;
      }
      const plan = String(data.plan || "free").toLowerCase();
      const isPaying = authIsPaying({ plan, isPaying: data.isPaying });
      const state = {
        isPaying,
        plan,
        status: isPaying ? "active" : "inactive",
        expiresAt: null,
        licenseKey: null,
        lastChecked: Date.now()
      };
      const auth = {
        signedIn: true,
        email: data.email || "",
        name: data.name || "",
        plan,
        isPaying,
        usage: data.usage || null,
        viaSession: true,
        error: null,
        checkedAt: Date.now()
      };
      chrome.storage.local.set({ subscriptionState: state, extensionAuth: auth }, () => {
        broadcastAuthChanged(auth);
        if (sendResponse) sendResponse({ status: "success", data: state, auth });
      });
    });
  });
}

// Verify the signed-in state against the web app and refresh plan + usage.
// The web app is the only place that decides which plan a user has.
function checkSubscriptionStatus(sendResponse) {
  chrome.storage.local.get(["settings", "subscriptionState", "extensionAuth"], (result) => {
    const settings = result.settings || {};
    const token = extensionToken(settings);
    const storedAuth = result.extensionAuth || {};

    if (!token) {
      // Connected through the real website's sign-in session (no extension
      // token yet on this deployment). Refresh through the website tab.
      if (storedAuth.viaSession && storedAuth.signedIn) {
        refreshWebSessionViaTab(settings, sendResponse);
        return;
      }
      const auth = {
        signedIn: false,
        email: "",
        name: "",
        plan: "free",
        isPaying: false,
        usage: null,
        viaSession: false,
        error: null,
        checkedAt: Date.now()
      };
      chrome.storage.local.set(
        { subscriptionState: freeSubscriptionState(), extensionAuth: auth },
        () => {
          if (sendResponse) sendResponse({ status: "success", data: freeSubscriptionState(), auth, unauthenticated: true });
        }
      );
      return;
    }

    // The extension token is accepted by /api/v1/extension/me, which returns
    // the plan, the paying flag and the usage allowances in one response.
    // /api/v1/me only reads the website cookie session and answers 401 to a
    // bearer token, so it is only a fallback for older deployments.
    const profileRoutes = ["/api/v1/extension/me", "/api/v1/me"];
    const askProfile = (index, lastStatus) => {
      if (index >= profileRoutes.length) {
        const err = new Error(lastStatus === 401 ? "unauthorized" : "No account route answered.");
        if (lastStatus === 401) err.unauthorized = true;
        throw err;
      }
      return fetch(`${webAppBase(settings)}${profileRoutes[index]}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store"
      }).then(async (res) => {
        // A 404 means this deployment does not have the route; try the next.
        // A 401 is only treated as a dead token when no later route answers.
        if (res.status === 404 || res.status === 401) return askProfile(index + 1, res.status);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      });
    };

    Promise.resolve()
      .then(() => askProfile(0))
      .then(async (data) => {
        // The web app answers with the plan name (free, starter, plus, pro).
        // Older responses nested it under the user or a subscription object.
        const plan =
          data.plan ||
          (data.user && data.user.plan) ||
          (data.subscription && data.subscription.plan) ||
          "free";
        const isPaying = planIsPaying(plan, data);
        // /api/v1/me carries the plan; the usage counters live at /api/v1/usage.
        let usage = data.usage || data.user?.usage || null;
        if (!usage) {
          try {
            const ures = await fetch(`${webAppBase(settings)}/api/v1/usage`, {
              method: "GET",
              headers: { Authorization: `Bearer ${token}` },
              cache: "no-store"
            });
            if (ures.ok) usage = await ures.json();
          } catch (e) {
            // Usage is optional; the plan still renders without it.
          }
        }
        const state = {
          isPaying,
          plan,
          status: isPaying ? "active" : "inactive",
          expiresAt: data.expires_at || null,
          licenseKey: null,
          lastChecked: Date.now()
        };
        const auth = {
          signedIn: true,
          email: (data.user && data.user.email) || data.email || "",
          name: (data.user && data.user.name) || data.name || "",
          plan,
          isPaying,
          usage,
          viaSession: false,
          error: null,
          checkedAt: Date.now()
        };
        chrome.storage.local.set({ subscriptionState: state, extensionAuth: auth }, () => {
          console.log("RINSE account:", auth.email, plan);
          broadcastAuthChanged(auth);
          if (sendResponse) sendResponse({ status: "success", data: state, auth });
        });
      })
      .catch((err) => {
        if (err && err.unauthorized) {
          clearExtensionAuth(sendResponse);
          return;
        }
        console.warn("Failed to check account status:", err.message);
        const auth = {
          signedIn: Boolean(token),
          email: "",
          name: "",
          plan: "free",
          isPaying: false,
          usage: null,
          viaSession: false,
          error: err.message,
          checkedAt: Date.now()
        };
        chrome.storage.local.get(["extensionAuth"], (stored) => {
          const previous = (stored && stored.extensionAuth) || {};
          const merged = { ...previous, ...auth, plan: previous.plan || auth.plan, isPaying: previous.isPaying || false, viaSession: previous.viaSession || false };
          chrome.storage.local.set({ extensionAuth: merged }, () => {
            broadcastAuthChanged(merged);
            if (sendResponse) sendResponse({ status: "success", auth: merged });
          });
        });
      });
  });
}

// Broadcast extensionEnabled state to all tabs when storage changes
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.extensionEnabled) {
    const enabled = changes.extensionEnabled.newValue !== false;
    chrome.tabs.query({}, (tabs) => {
      for (const tab of tabs) {
        if (tab.id) {
          chrome.tabs.sendMessage(tab.id, {
            action: enabled ? "enableExtension" : "disableExtension",
          }).catch(() => {}); // Ignore tabs without content script
        }
      }
    });
  }
});

// Handle context menu clicks
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab || !tab.id) return;
  
  if (info.menuItemId === "rinseScanSelectedText") {
    chrome.tabs.sendMessage(tab.id, {
      action: "scanSelectedText",
      text: info.selectionText
    });
  } else if (info.menuItemId === "rinseScanSelectedImage") {
    chrome.tabs.sendMessage(tab.id, {
      action: "scanSelectedImage",
      url: info.srcUrl
    });
  } else if (info.menuItemId === "rinseToggleHideAI") {
    const tabId = tab.id;
    // Read current per-tab hide state, toggle it, and notify the content script
    const storageKey = `hideAI_${tabId}`;
    chrome.storage.local.get([storageKey], (result) => {
      const currentlyHidden = Boolean(result[storageKey]);
      const nextHidden = !currentlyHidden;
      chrome.storage.local.set({ [storageKey]: nextHidden });
      chrome.tabs.sendMessage(tabId, {
        action: "applyHideAI",
        hide: nextHidden
      });
      chrome.contextMenus.update("rinseToggleHideAI", {
        title: nextHidden ? "Show AI Generated Content" : "Hide AI Generated Content"
      });
    });
  }
});

// Listener for runtime messages
// Deliver a message to a tab's content script. If the script is not there
// (the extension was installed or reloaded after the page loaded), inject it
// and try once more instead of telling the user to reload the page.
function injectContentScripts(tabId) {
  return new Promise((resolve) => {
    if (!chrome.scripting || !chrome.scripting.executeScript) return resolve(false);
    chrome.scripting.executeScript(
      { target: { tabId }, files: ["ai-image-detector.js", "content.js"] },
      () => resolve(!chrome.runtime.lastError)
    );
  });
}

function sendToTab(tabId, message, attempt) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, message, (response) => {
      if (!chrome.runtime.lastError) return resolve({ response });
      if (attempt > 0) {
        return resolve({ error: chrome.runtime.lastError.message || "no content script" });
      }
      injectContentScripts(tabId).then((ok) => {
        if (!ok) return resolve({ error: "This page cannot run the scanner." });
        setTimeout(() => sendToTab(tabId, message, attempt + 1).then(resolve), 200);
      });
    });
  });
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === "sendToContent") {
    const tabId = request.tabId;
    if (!tabId) {
      sendResponse({ status: "error", error: "No active tab." });
      return false;
    }
    sendToTab(tabId, request.message || {}, 0).then((result) => {
      if (result.error) {
        sendResponse({ status: "error", error: result.error });
        return;
      }
      sendResponse({ status: "success", data: result.response });
    });
    return true; // async response
  }

  if (request.action === "updateBadge") {
    const tabId = sender.tab ? sender.tab.id : request.tabId;
    if (tabId) {
      const count = request.count;
      const text = count > 0 ? count.toString() : "";
      
      chrome.action.setBadgeText({ tabId: tabId, text: text });
      
      // Select badge color based on count and risk
      let badgeColor = "#10B981"; // Green for clean
      if (count > 5) {
        badgeColor = "#EF4444"; // Red for high danger
      } else if (count > 0) {
        badgeColor = "#F59E0B"; // Amber for warning
      }
      
      chrome.action.setBadgeBackgroundColor({ tabId: tabId, color: badgeColor });
    }
    sendResponse({ status: "success" });
  }
  
  else if (request.action === "saveScan") {
    chrome.storage.local.get(["scanHistory", "devStats"], (result) => {
      let history = result.scanHistory || [];
      
      // Prevent duplicates of the same URL by removing prior entries
      history = history.filter(item => item.url !== request.data.url);
      
      // Add new scan to start of history
      history.unshift({
        url: request.data.url,
        title: request.data.title,
        score: request.data.score,
        stats: request.data.stats,
        timestamp: Date.now()
      });
      
      // Limit history to last 50 items
      if (history.length > 50) {
        history = history.slice(0, 50);
      }
      
      // Cumulative dev counters (survive the 50-item history cap)
      const stats = request.data.stats || {};
      const prev = result.devStats || {};
      // A scan "found AI" when at least one item was flagged at 55+ (the
      // badge/flagging threshold) - text, image, or video.
      const foundAi = (stats.textCount || 0) + (stats.imageCount || 0) + (stats.videoCount || 0) > 0;
      const devStats = {
        totalScans: (prev.totalScans || 0) + 1,
        totalTextFlags: (prev.totalTextFlags || 0) + (stats.textCount || 0),
        totalImageFlags: (prev.totalImageFlags || 0) + (stats.imageCount || 0),
        totalVideoFlags: (prev.totalVideoFlags || 0) + (stats.videoCount || 0),
        scansWithAi: (prev.scansWithAi || 0) + (foundAi ? 1 : 0),
        totalScoreSum: (prev.totalScoreSum || 0) + (request.data.score || 0),
        lastScanAt: Date.now(),
        lastScanUrl: request.data.url || ""
      };
      
      chrome.storage.local.set({ scanHistory: history, devStats: devStats }, () => {
        sendResponse({ status: "success", history: history });
      });
    });
    return true; // Keep message channel open for async response
  }
  
  else if (request.action === "checkBackend") {
    checkBackendHealth((response) => {
      sendResponse(response);
    });
    return true; // Keep message channel open for async response
  }
  
  else if (request.action === "getDevStats") {
    chrome.storage.local.get(["devStats", "scanHistory", "settings", "extensionEnabled", "backendStatus", "deployedBackendStatus", "localBackendStatus"], (result) => {
      const devStats = result.devStats || {};
      const settings = result.settings || {};
      const activeBase = resolveBackendBaseUrl(settings);
      sendResponse({
        status: "success",
        data: {
          backend: result.backendStatus || null,
          deployedBackend: result.deployedBackendStatus || null,
          localBackend: result.localBackendStatus || null,
          extensionEnabled: result.extensionEnabled !== false,
          apiMode: settings.apiMode || "cloud",
          apiTarget: activeBase === LOCAL_API_URL ? "local" : "deployed",
          apiUrl: activeBase,
          localUrl: LOCAL_API_URL,
          deployedUrl: DEPLOYED_API_URL,
          sensitivity: settings.sensitivity ?? 50,
          stats: {
            totalScans: devStats.totalScans || 0,
            totalTextFlags: devStats.totalTextFlags || 0,
            totalImageFlags: devStats.totalImageFlags || 0,
            totalVideoFlags: devStats.totalVideoFlags || 0,
            scansWithAi: devStats.scansWithAi || 0,
            totalScoreSum: devStats.totalScoreSum || 0,
            lastScanAt: devStats.lastScanAt || null,
            lastScanUrl: devStats.lastScanUrl || "",
            recentScans: (result.scanHistory || []).length
          }
        }
      });
    });
    return true; // Keep message channel open for async response
  }
  
  // Bytes for the on-device detector when a page image taints the canvas
  // (cross-origin CDN without CORS). No backend call, so no scan is counted.
  else if (request.action === "fetchImageForLocalScan") {
    const localUrl = request.url;
    if (!localUrl || !/^https?:/i.test(localUrl)) {
      sendResponse({ status: "error", error: "unsupported URL" });
      return false;
    }
    relayImage(localUrl).then((relay) => {
      if (!relay || relay.dataUrl.length > 12 * 1024 * 1024) {
        sendResponse({ status: "error", error: "image bytes unavailable" });
        return;
      }
      sendResponse({ status: "success", dataUrl: relay.dataUrl, marker: relay.marker });
    });
    return true; // Keep the message channel open for the async response
  }

  else if (request.action === "fetchImageMetadata") {
    // The full forensic ensemble runs on the backend. The on-device detector
    // only adds two free, local signals (a watermark/marker hit and a pixel
    // score capped at SUSPICIOUS); it never replaces the backend verdict.
    const imgUrl = request.url;
    chrome.storage.local.get(["settings"], (result) => {
      const settings = result.settings || {};

      // Alt/Option + pointer image scans go straight to the HF Space. Automatic
      // page images are scored locally in content.js and never reach this.
      if (settings.apiMode !== "cloud" && !request.directHf) {
        sendResponse({
          status: "backend_offline",
          found: false,
          connected: false,
          url: imgUrl,
          error: "Heuristics (Offline) mode does not use a network image scan."
        });
        return;
      }

      const base = resolveBackendBaseUrl(settings);

      // Guard: blob: URLs are session-local references the backend cannot
      // fetch, and anything that is not http(s)/data: would be rejected 400.
      if (imgUrl.startsWith("blob:") || (!imgUrl.startsWith("data:") && !imgUrl.startsWith("http://") && !imgUrl.startsWith("https://"))) {
        sendResponse({
          status: "error",
          found: false,
          url: imgUrl,
          error: "This image uses a blob:/unsupported URL the backend cannot fetch — open it in a tab and scan it from the Playground."
        });
        return;
      }

      // The request goes through the backend pool (round-robin + failover),
      // so a sleeping primary Space does not block the scan.
      const body = imgUrl.startsWith("data:")
        ? { image_base64: imgUrl }
        : { image_url: imgUrl };
      // Page-declared provenance context (alt text, caption, page title/URL,
      // surrounding post text) rides along; the backend's AI-metadata layer
      // scans it as provenance evidence. Sanitized to plain strings.
      const ctx = request.context && typeof request.context === "object" ? request.context : {};
      const pickStr = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
      if (pickStr(ctx.alt_text, 400)) body.alt_text = pickStr(ctx.alt_text, 400);
      if (pickStr(ctx.page_title, 200)) body.page_title = pickStr(ctx.page_title, 200);
      if (pickStr(ctx.page_url, 500)) body.page_url = pickStr(ctx.page_url, 500);
      if (pickStr(ctx.page_context, 1500)) body.page_context = pickStr(ctx.page_context, 1500);

      // Cloud scans go through the RINSE web app, which checks the plan and
      // meters the scan before it calls the HF Space. Local mode keeps the
      // direct detector path for development.
      const isLocal = resolveBackendBaseUrl(settings) === LOCAL_API_URL;
      const postPredict = async (rawPayload) => {
        if (isLocal) {
          const data = await postToBackend(settings, "/predict", rawPayload, 150000);
          return verdictResponse(data, imgUrl);
        }
        const data = await postScanViaWeb(settings, "image", imageScanPayload(rawPayload), 150000);
        return verdictResponse(data, imgUrl);
      };
      (async () => {
        let lastErr = null;
        // Stop at a plan/quota refusal: retrying would not change the answer.
        const refused = (err) => Boolean(err && (err.quota || err.unauthorized));
        const fail = (err) => {
          sendResponse({
            status: "error",
            found: false,
            connected: true,
            url: imgUrl,
            error: err && err.message ? err.message : "Image analysis request failed."
          });
        };
        // Relay the bytes from the browser first when the page URL is a normal
        // http(s) image. Some CDNs reject a server-side download while the
        // browser already has the image.
        if (!imgUrl.startsWith("data:")) {
          const relay = await relayImage(imgUrl);
          if (relay) {
            const relayed = { ...body, image_base64: relay.dataUrl };
            delete relayed.image_url;
            try {
              sendResponse(await postPredict(relayed));
              return;
            } catch (err) {
              if (refused(err)) { fail(err); return; }
              lastErr = err;
            }
          }
        }
        try {
          sendResponse(await postPredict(body));
          return;
        } catch (err) {
          lastErr = err;
        }
        fail(lastErr);
      })();
    });
    return true; // Keep message channel open for async response
  }
  
  else if (request.action === "analyzeVideoFrames") {
    // Cloud-mode video analysis: send browser-extracted frames to the backend's
    // /predict/video/deep endpoint for the full spatio-temporal ensemble. The
    // frames are a contiguous native-rate capture and frameIntervalSeconds is
    // the real per-frame spacing - without it the backend disables the
    // temporal layers rather than voting on aliased data.
    chrome.storage.local.get(["settings"], (result) => {
      const settings = result.settings || {};
      const frames = request.frames || [];
      if ((settings.apiMode !== "cloud" && !request.directHf) || frames.length < 3) {
        sendResponse({ status: "success", found: false });
        return;
      }
      const payload = { frames_base64: frames };
      if (typeof request.frameIntervalSeconds === "number" &&
          isFinite(request.frameIntervalSeconds) && request.frameIntervalSeconds > 0 &&
          request.frameIntervalSeconds <= 0.5) {
        payload.frame_interval_seconds = request.frameIntervalSeconds;
      }
      // Stable identity so a repeat scan of the same video hits the scan cache
      // even though the captured frame bytes differ every time.
      if (typeof request.videoSource === "string" && request.videoSource) {
        payload.video_source = request.videoSource.slice(0, 800);
      }
      if (typeof request.videoDurationSeconds === "number" &&
          isFinite(request.videoDurationSeconds) && request.videoDurationSeconds > 0) {
        payload.video_duration_seconds = request.videoDurationSeconds;
      }
      // Cloud videos go through the RINSE web app so plan usage is counted.
      const scanPayload = {
        framesBase64: frames,
        ...(payload.frame_interval_seconds !== undefined ? { frameIntervalSeconds: payload.frame_interval_seconds } : {}),
        ...(payload.video_source ? { videoSource: payload.video_source } : {}),
        ...(payload.video_duration_seconds !== undefined ? { videoDurationSeconds: payload.video_duration_seconds } : {})
      };
      const isLocal = resolveBackendBaseUrl(settings) === LOCAL_API_URL;
      const analysis = (isLocal
        ? postToBackend(settings, "/predict/video/deep", payload, 180000)
        : postScanViaWeb(settings, "video", scanPayload, 180000));
      analysis
        .then((data) => {
          sendResponse(verdictResponse(data, request.url));
        })
        .catch((err) => {
          const detail = err && err.message ? err.message : "Video analysis failed.";
          console.warn("Cloud video analysis failed:", detail);
          sendResponse({ status: "success", found: false, error: detail });
        });
    });
    return true; // Keep message channel open for async response
  }

  else if (request.action === "analyzeVideoUrl") {
    // Cloud-mode fallback for videos whose frames cannot be extracted in the
    // browser (CORS-tainted cross-origin players). The backend fetches the
    // source itself and resolves platform pages via yt-dlp when installed.
    chrome.storage.local.get(["settings"], (result) => {
      const settings = result.settings || {};
      if ((settings.apiMode !== "cloud" && !request.directHf) || !request.url) {
        sendResponse({ status: "success", found: false });
        return;
      }
      // Forward page context for AI-provenance metadata detection (caption,
      // page title, URL) - matches the image scan context behavior.
      const ctx = request.context && typeof request.context === "object" ? request.context : {};
      const pickStr = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
      const payload = { video_url: request.url };
      if (pickStr(ctx.source_caption, 2000)) payload.source_caption = pickStr(ctx.source_caption, 2000);
      if (pickStr(ctx.page_title, 200)) payload.page_title = pickStr(ctx.page_title, 200);
      if (pickStr(ctx.page_url, 500)) payload.page_url = pickStr(ctx.page_url, 500);
      if (pickStr(ctx.page_context, 1500)) payload.page_context = pickStr(ctx.page_context, 1500);
      // Cloud video URLs go through the RINSE web app so plan usage is counted.
      const scanPayload = {
        videoUrl: request.url,
        ...(payload.source_caption ? { sourceCaption: payload.source_caption } : {}),
        ...(payload.page_title ? { pageTitle: payload.page_title } : {}),
        ...(payload.page_url ? { pageUrl: payload.page_url } : {}),
        ...(payload.page_context ? { pageContext: payload.page_context } : {})
      };
      const isLocal = resolveBackendBaseUrl(settings) === LOCAL_API_URL;
      const analysis = (isLocal
        ? postToBackend(settings, "/predict/video/deep", payload, 180000)
        : postScanViaWeb(settings, "video", scanPayload, 180000));
      analysis
        .then((data) => {
          sendResponse(verdictResponse(data, request.url));
        })
        .catch((err) => {
          const detail = err && err.message ? err.message : "Server-side video fetch failed.";
          console.warn("Cloud video URL analysis failed:", detail);
          sendResponse({ status: "success", found: false, error: detail });
        });
    });
    return true; // Keep message channel open for async response
  }
  
  else if (request.action === "analyzeText") {
    // StoryScope narrative-structure text detector (/predict/storyscope).
    // Runs the offline rule-based engine by default; no image/video payload.
    const text = typeof request.text === "string" ? request.text.trim() : "";
    if (!text) {
      sendResponse({ status: "error", error: "No text provided." });
      return false;
    }
    chrome.storage.local.get(["settings"], (result) => {
      const settings = result.settings || {};
      // Page text scanning runs locally in content.js. If this handler is ever
      // called directly, it uses the HF Space and never the RINSE website.
      const requestText = postToHfDirect(settings, "/predict/storyscope", { text: text.slice(0, 100000) }, 60000)
        .then((data) => (data && data.verdict) || data);
      requestText
        .then((v) => {
          if (!v || typeof v.score !== "number") {
            sendResponse({ status: "error", error: "StoryScope returned an invalid verdict." });
            return;
          }
          sendResponse({
            status: "success",
            found: true,
            score: v.score,
            label: v.label,
            reasons: Array.isArray(v.reasons) ? v.reasons : [],
            storyscope: {
              engine: v.engine || "storyscope",
              mode: v.mode || "heuristic",
              feature_source: v.feature_source || "",
              model: v.model || "",
              probability: v.probability,
              features_extracted: v.features_extracted,
              features_total: v.features_total,
              dimensions: Array.isArray(v.dimensions) ? v.dimensions : [],
              top_tells: Array.isArray(v.top_tells) ? v.top_tells : [],
              warnings: Array.isArray(v.warnings) ? v.warnings : [],
              latency_ms: v.latency_ms || null
            }
          });
        })
        .catch((err) => {
          sendResponse({
            status: "error",
            found: false,
            error: (err && err.message) || "StoryScope request failed."
          });
        });
    });
    return true; // Keep message channel open for async response
  }

  else if (request.action === "getAuthState") {
    // A stored token or a signed-in website session means "connected": the
    // web app checks the account on every scan, so a failed profile refresh
    // (offline network) must not switch the extension off. Only 401 clears it.
    chrome.storage.local.get(["extensionAuth", "settings", "scanQuota", "subscriptionState"], (result) => {
      const settings = result.settings || {};
      const auth = result.extensionAuth || {};
      const token = extensionToken(settings);
      const viaSession = Boolean(auth.viaSession && auth.signedIn);
      const signedIn = Boolean(token || viaSession);
      const plan = String(auth.plan || (result.subscriptionState && result.subscriptionState.plan) || "free").toLowerCase();
      const isPaying = signedIn && (authIsPaying({ plan, isPaying: auth.isPaying }) || Boolean(result.subscriptionState && result.subscriptionState.isPaying));
      if (sendResponse) {
        sendResponse({
          status: "success",
          data: {
            signedIn,
            isPaying,
            email: auth.email || "",
            name: auth.name || "",
            plan,
            usage: auth.usage || null,
            quota: result.scanQuota || null,
            error: auth.error || null,
            checkedAt: auth.checkedAt || null
          }
        });
      }
      const stale = !auth.checkedAt || Date.now() - auth.checkedAt > 10 * 60_000;
      if (signedIn && stale) {
        // Refresh the plan and usage in the background; the answer above does
        // not wait for the network.
        checkSubscriptionStatus();
      }
    });
    return true;
  }

  else if (request.action === "openConnectPage") {
    chrome.storage.local.get(["settings"], (result) => {
      const base = webAppBase(result.settings);
      // The connect page mints a durable extension token for the signed-in
      // account (it sends a signed-out user to sign-in first).
      const url = `${base}/extension/connect`;
      chrome.tabs.create({ url }, () => {
        if (sendResponse) sendResponse({ status: "success", url });
      });
    });
    return true;
  }

  else if (request.action === "webSessionUpdate") {
    chrome.storage.local.get(["settings"], (result) => {
      const settings = result.settings || {};
      let allowed = false;
      try {
        const senderOrigin = new URL(sender.tab && sender.tab.url ? sender.tab.url : "").origin;
        const appOrigin = new URL(webAppBase(settings)).origin;
        allowed = senderOrigin === appOrigin;
      } catch (e) {
        allowed = false;
      }
      if (!allowed) {
        sendResponse({ status: "error", error: "Untrusted origin." });
        return;
      }
      // A stored extension token is the source of truth for the account.
      // Ignore website-session updates while it exists so a transient read in
      // a website tab cannot overwrite a paid plan with a stale free one.
      if (extensionToken(settings)) {
        sendResponse({ status: "success", ignored: true });
        return;
      }
      if (!request.signedIn) {
        const auth = {
          signedIn: false,
          email: "",
          name: "",
          plan: "free",
          isPaying: false,
          usage: null,
          viaSession: false,
          error: null,
          checkedAt: Date.now()
        };
        chrome.storage.local.set(
          { subscriptionState: freeSubscriptionState(), extensionAuth: auth },
          () => {
            broadcastAuthChanged(auth);
            sendResponse({ status: "success", auth });
          }
        );
        return;
      }
      const plan = String(request.plan || "free").toLowerCase();
      const isPaying = authIsPaying({ plan, isPaying: request.isPaying });
      const state = {
        isPaying,
        plan,
        status: isPaying ? "active" : "inactive",
        expiresAt: null,
        licenseKey: null,
        lastChecked: Date.now()
      };
      const auth = {
        signedIn: true,
        email: request.email || "",
        name: request.name || "",
        plan,
        isPaying,
        usage: request.usage || null,
        viaSession: true,
        error: null,
        checkedAt: Date.now()
      };
      chrome.storage.local.set({ subscriptionState: state, extensionAuth: auth }, () => {
        console.log("RINSE website session:", auth.email, plan, isPaying);
        broadcastAuthChanged(auth);
        sendResponse({ status: "success", data: state, auth });
      });
    });
    return true;
  }

  else if (request.action === "extensionAuthToken") {
    const token = String(request.token || "").trim();
    if (!token) {
      if (sendResponse) sendResponse({ status: "error", error: "Empty token." });
      return true;
    }
    chrome.storage.local.get(["settings"], (result) => {
      const settings = { ...(result.settings || {}), authToken: token };
      chrome.storage.local.set({ settings }, () => {
        console.log("RINSE account connected.");
        checkSubscriptionStatus((res) => {
          if (sendResponse) sendResponse(res || { status: "success" });
        });
      });
    });
    return true;
  }

  else if (request.action === "disconnectAccount") {
    clearExtensionAuth((res) => {
      if (sendResponse) sendResponse({ status: "success", auth: res && res.auth });
    });
    return true;
  }

  else if (request.action === "syncSubscription") {
    checkSubscriptionStatus((response) => {
      sendResponse(response);
    });
    return true; // Keep message channel open for async response
  }
  
  else if (request.action === "getSubscriptionState") {
    chrome.storage.local.get(["subscriptionState"], (result) => {
      sendResponse({
        status: "success",
        data: result.subscriptionState || {
          isPaying: false,
          plan: "free",
          status: "inactive",
          expiresAt: null,
          licenseKey: null,
          lastChecked: null
        }
      });
    });
    return true;
  }
  
  return true; // Keep channel open
});
