(() => {
  const DEFAULT_SERVER = "127.0.0.1:8182";
  const DEFAULT_FPS = 10;
  const RECONNECT_MS = 2000;
  const ACTIVE_SESSION_STATES = new Set([4, 5]); // Racing, Checkered
  const POSITION_MODE = "overall"; // overall | class
  const UNSAFE_THRESHOLD = 1;
  const CAUTION_THRESHOLD = 4;
  const HIDE_IF_SPEED_ABOVE = 8.33; // 30 km/h
  const HIDE_IF_GAP_ABOVE = 10;

  const REQUEST_PARAMS = [
    "PlayerCarIdx",
    "CarIdxPosition",
    "CarIdxClassPosition",
    "CarIdxEstTime",
    "CarIdxLapDistPct",
    "CarIdxTrackSurface",
    "CarIdxOnPitRoad",
    "OnPitRoad",
    "PlayerCarInPitStall",
    "SessionState",
    "CarIdxLapCompleted",
    "CarIdxBestLapTime",
    "CarIdxLastLapTime",
    "Speed",
  ];
  const REQUEST_PARAMS_ONCE = ["DriverInfo"];

  const el = {
    banner: document.getElementById("rejoinBanner"),
    stateLabel: document.getElementById("stateLabel"),
    gapValue: document.getElementById("gapValue"),
  };

  let ws = null;
  let reconnectTimer = null;
  let shouldReconnect = false;
  let lastData = null;
  let paceCarIdxSet = new Set();

  function safeParse(text) {
    try {
      return JSON.parse(text.replace(/\bNaN\b/g, "null"));
    } catch (_error) {
      return null;
    }
  }

  function setBannerVisibility(visible) {
    const rootStyle = document.documentElement.style;
    rootStyle.setProperty("--app-opacity", visible ? "1" : "0");
    rootStyle.setProperty("--widget-padding", visible ? "8px" : "0px");
    rootStyle.setProperty("background", "transparent");
    rootStyle.height = visible ? "100%" : "0px";
    document.body.style.background = "transparent";
    document.body.style.height = visible ? "100%" : "0px";
    if (el.banner) {
      if (visible) {
        el.banner.style.background = "";
        el.banner.style.borderColor = "";
      } else {
        el.banner.style.background = "transparent";
        el.banner.style.borderColor = "transparent";
      }
    }
    if (visible) {
      updateBannerFontSize();
    }
  }

  function setBannerState(state, gapSec) {
    el.banner.classList.remove("state-safe", "state-caution", "state-unsafe", "state-unknown");
    const cls =
      state === "SAFE" ? "state-safe" :
      state === "CAUTION" ? "state-caution" :
      state === "UNSAFE" ? "state-unsafe" : "state-unknown";
    el.banner.classList.add(cls);
    el.stateLabel.textContent = state;
    el.gapValue.textContent = Number.isFinite(gapSec) ? `${gapSec.toFixed(2)} s` : "--.- s";
  }

  function updateBannerFontSize() {
    const bannerHeight = el.banner ? el.banner.clientHeight : 0;
    if (bannerHeight <= 0) {
      return;
    }
    const nextSizePx = Math.max(1, bannerHeight * 0.35);
    document.documentElement.style.setProperty("--banner-font-size", `${nextSizePx}px`);
  }

  function toNum(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }

  function updatePaceCarSet(data) {
    if (!data || typeof data !== "object" || !data.DriverInfo || !Array.isArray(data.DriverInfo.Drivers)) {
      return;
    }

    const nextSet = new Set();
    for (const driver of data.DriverInfo.Drivers) {
      const isPaceCar = driver && (driver.CarIsPaceCar === 1 || driver.CarIsPaceCar === true || driver.CarIsPaceCar === "1");
      if (!isPaceCar) {
        continue;
      }
      const idx = toNum(driver.CarIdx);
      if (idx !== null) {
        nextSet.add(idx);
      }
    }
    paceCarIdxSet = nextSet;
  }

  function getArr(data, key) {
    return data && Array.isArray(data[key]) ? data[key] : null;
  }

  function isCarPitOrInvalid(data, carIdx, isPlayer) {
    if (paceCarIdxSet.has(carIdx)) {
      return { invalid: true, reason: `Car ${carIdx}: pace car` };
    }

    const lapDist = getArr(data, "CarIdxLapDistPct");
    const onPitRoadArr = getArr(data, "CarIdxOnPitRoad");

    if (!lapDist || toNum(lapDist[carIdx]) === null || lapDist[carIdx] < 0) {
      return { invalid: true, reason: `Car ${carIdx}: invalid LapDistPct` };
    }

    if (onPitRoadArr && onPitRoadArr[carIdx]) {
      return { invalid: true, reason: `Car ${carIdx}: on pit road` };
    }

    if (isPlayer) {
      if (data.OnPitRoad === true) {
        return { invalid: true, reason: "Player OnPitRoad=true" };
      }
      if (data.PlayerCarInPitStall === true) {
        return { invalid: true, reason: "PlayerCarInPitStall=true" };
      }
    }

    return { invalid: false, reason: "" };
  }

  function validateTelemetrySample(data) {
    const required = ["PlayerCarIdx", "CarIdxPosition", "CarIdxEstTime"];
    const missing = required.filter((k) => !(k in data));
    if (missing.length > 0) {
      return { ok: false, reason: `Missing fields: ${missing.join(", ")}` };
    }

    if (!ACTIVE_SESSION_STATES.has(data.SessionState)) {
      return { ok: false, reason: `SessionState=${data.SessionState} not active` };
    }

    if (!Array.isArray(data.CarIdxPosition) || !Array.isArray(data.CarIdxEstTime)) {
      return { ok: false, reason: "CarIdxPosition/CarIdxEstTime must be arrays" };
    }

    const playerIdx = data.PlayerCarIdx;
    if (!Number.isInteger(playerIdx) || playerIdx < 0) {
      return { ok: false, reason: `Invalid PlayerCarIdx=${playerIdx}` };
    }

    return { ok: true, reason: "" };
  }

  function getBehindCarGapSec(data, mode) {
    const sampleValid = validateTelemetrySample(data);
    if (!sampleValid.ok) {
      return { ok: false, reason: sampleValid.reason, fallback: "TODO: LapDistPct + lap time fallback" };
    }

    const playerIdx = data.PlayerCarIdx;
    const posKey = mode === "class" ? "CarIdxClassPosition" : "CarIdxPosition";
    const posArr = getArr(data, posKey);
    const estArr = getArr(data, "CarIdxEstTime");
    if (!posArr || !estArr) {
      return { ok: false, reason: `Invalid arrays for ${posKey} or CarIdxEstTime`, fallback: "TODO: fallback estimate" };
    }

    const playerEst = toNum(estArr[playerIdx]);
    if (playerEst === null) {
      return { ok: false, reason: `Invalid player CarIdxEstTime[${playerIdx}]`, fallback: "TODO: fallback estimate" };
    }

    const playerFilter = isCarPitOrInvalid(data, playerIdx, true);
    if (playerFilter.invalid) {
      return { ok: false, reason: playerFilter.reason };
    }

    const validCars = [];
    for (let i = 0; i < estArr.length; i += 1) {
      if (i === playerIdx) {
        continue;
      }
      const est = toNum(estArr[i]);
      if (est === null) {
        continue;
      }
      const carFilter = isCarPitOrInvalid(data, i, false);
      if (carFilter.invalid) {
        continue;
      }
      validCars.push({ idx: i, est, pos: toNum(posArr[i]) });
    }

    const myPosRaw = posArr[playerIdx];
    const myPos = toNum(myPosRaw);
    const canUsePosition = myPos !== null && myPos > 0;

    if (canUsePosition) {
      const behindPos = myPos + 1;
      const byPos = validCars.find((c) => c.pos === behindPos);
      if (byPos) {
        return {
          ok: true,
          source: "position",
          playerIdx,
          behindIdx: byPos.idx,
          myPos,
          behindPos,
          gapSec: byPos.est - playerEst,
          playerEst,
          behindEst: byPos.est,
          posKey,
        };
      }
    }

    if (validCars.length === 0) {
      return { ok: false, reason: "No valid cars for EstTime fallback" };
    }

    // Fallback: dynamic nearest car behind by EstTime in this tick (no index caching).
    // For this bridge/log format, behind car is the nearest with est <= player est.
    const carsBehindPlayer = validCars
      .filter((c) => c.est <= playerEst)
      .sort((a, b) => b.est - a.est);
    if (carsBehindPlayer.length > 0) {
      const behind = carsBehindPlayer[0];
      return {
        ok: true,
        source: "estTimeFallback",
        playerIdx,
        behindIdx: behind.idx,
        myPos,
        behindPos: null,
        gapSec: playerEst - behind.est,
        playerEst,
        behindEst: behind.est,
        posKey,
      };
    }

    return { ok: false, reason: "No behind car found by position or EstTime fallback" };
  }

  function computeDecision(gapSec, unsafeThreshold, cautionThreshold) {
    if (!Number.isFinite(gapSec)) {
      return "UNKNOWN";
    }
    if (gapSec < unsafeThreshold) {
      return "UNSAFE";
    }
    if (gapSec < cautionThreshold) {
      return "CAUTION";
    }
    return "SAFE";
  }

  function renderTelemetry(data) {
    const speed = toNum(data.Speed);
    if (speed !== null && speed > HIDE_IF_SPEED_ABOVE) {
      setBannerVisibility(false);
      return;
    }

    const mode = POSITION_MODE;
    const unsafeThreshold = UNSAFE_THRESHOLD;
    const cautionThreshold = Math.max(unsafeThreshold, CAUTION_THRESHOLD);

    const result = getBehindCarGapSec(data, mode);
    if (!result.ok) {
      setBannerVisibility(false);
      return;
    }

    if (!Number.isFinite(result.gapSec) || result.gapSec > HIDE_IF_GAP_ABOVE) {
      setBannerVisibility(false);
      return;
    }

    const decision = computeDecision(result.gapSec, unsafeThreshold, cautionThreshold);
    setBannerVisibility(true);
    setBannerState(decision, result.gapSec);
  }

  function connect() {
    if (ws && ws.readyState <= 1) {
      return;
    }

    shouldReconnect = true;
    const server = DEFAULT_SERVER;
    const fps = DEFAULT_FPS;
    ws = new WebSocket(`ws://${server}/ws`);

    ws.onopen = () => {
      ws.send(JSON.stringify({
        fps,
        readIbt: false,
        requestParams: REQUEST_PARAMS,
        requestParamsOnce: REQUEST_PARAMS_ONCE,
      }));
    };

    ws.onmessage = (event) => {
      const payload = safeParse(event.data);
      if (!payload || typeof payload !== "object") {
        return;
      }
      const data = payload.data && typeof payload.data === "object" ? payload.data : payload;
      updatePaceCarSet(data);
      lastData = data;
      renderTelemetry(data);
    };

    ws.onclose = () => {
      ws = null;
      if (shouldReconnect) {
        reconnectTimer = setTimeout(connect, RECONNECT_MS);
      }
    };

    ws.onerror = () => {};
  }

  const bannerResizeObserver = new ResizeObserver(() => {
    updateBannerFontSize();
  });
  bannerResizeObserver.observe(el.banner);

  setBannerVisibility(false);
  setBannerState("UNKNOWN", null);
  updateBannerFontSize();
  connect();
})();
