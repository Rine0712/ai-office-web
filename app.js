/**
 * AI 비서실 — 웹 대시보드
 *
 * - Google Identity Services 로그인 → relay 세션 토큰(24h)을 sessionStorage에만 저장
 * - 탭 1(비서실 지시): 25초 폴링, 화면에 띄운 답변은 즉시 ack
 * - 탭 2(에이전트 채팅방): 28초마다 피드 동기화, 정리·되돌리기는 화면에서만
 * - 회의 마지막 턴이 끝나면 결과 팝업 1회
 */
(function () {
  "use strict";

  /* ------------------------------------------------------------------ */
  /* 설정                                                                */
  /* ------------------------------------------------------------------ */

  const config = window.AI_OFFICE_CONFIG || {};
  const RELAY_URL = String(config.RELAY_URL || "").trim().replace(/\/+$/, "");
  const GOOGLE_CLIENT_ID = String(config.GOOGLE_CLIENT_ID || "").trim();

  const CONFIGURED =
    Boolean(GOOGLE_CLIENT_ID) &&
    GOOGLE_CLIENT_ID.indexOf("YOUR_GOOGLE_CLIENT_ID") === -1 &&
    /^https?:\/\//.test(RELAY_URL) &&
    RELAY_URL.indexOf("YOUR-SERVICE") === -1;

  const KEYS = {
    session: "ai_office_session",
    mode: "ai_office_mode",
    turns: "ai_office_turns",
    target: "ai_office_target",
    watch: "ai_office_watch_meetings",
    shown: "ai_office_shown_meetings",
  };

  const OFFICE_POLL_MS = 25000; // 25초
  const ROOM_POLL_MS = 28000; // 28초
  const MEETING_TURNS = [4, 6, 8];
  const DEFAULT_TURNS = 4;

  const SOURCE_LABEL = {
    pickle: "피클AI",
    "agent-room": "메타 뮤즈",
    web: "나",
  };

  const SOURCE_EMOJI = {
    pickle: "🤖",
    "agent-room": "🎨",
    web: "🙋",
  };

  /* ------------------------------------------------------------------ */
  /* 상태                                                                */
  /* ------------------------------------------------------------------ */

  const state = {
    session: null,
    tab: "office",
    mode: "single",
    turns: DEFAULT_TURNS,
    target: "agent-room",
    feed: [],
    shown: new Set(),
    watch: new Set(),
    known: new Map(),
    acked: new Set(),
    acking: false,
    roomClearedAt: 0,
    officeTimer: null,
    roomTimer: null,
    sending: false,
    modalOpen: false,
    googleReady: false,
    toastTimer: null,
  };

  /* ------------------------------------------------------------------ */
  /* 작은 도구                                                           */
  /* ------------------------------------------------------------------ */

  const $ = (selector) => document.querySelector(selector);

  function storageGet(storage, key, fallback) {
    try {
      const raw = storage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch (error) {
      return fallback;
    }
  }

  function storageSet(storage, key, value) {
    try {
      storage.setItem(key, JSON.stringify(value));
    } catch (error) {
      /* 저장 공간이 막혀도 화면은 계속 동작한다 */
    }
  }

  function storageRemove(storage, key) {
    try {
      storage.removeItem(key);
    } catch (error) {
      /* noop */
    }
  }

  function readSession(key, fallback) {
    return storageGet(window.sessionStorage, key, fallback);
  }

  function writeSession(key, value) {
    storageSet(window.sessionStorage, key, value);
  }

  function readLocal(key, fallback) {
    return storageGet(window.localStorage, key, fallback);
  }

  function writeLocal(key, value) {
    storageSet(window.localStorage, key, value);
  }

  function formatTime(iso) {
    if (!iso) return "";
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return "";
    return date.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", hour12: false });
  }

  function timeValue(iso) {
    const time = Date.parse(iso || "");
    return Number.isNaN(time) ? 0 : time;
  }

  function stripTurnHeader(item) {
    const raw = item.message || "";
    if (!item.meeting_id) return raw;
    const topic = item.topic || "";
    if (topic) {
      const header = `[자동 회의 ${item.turn_index}/${item.max_turns}] ${topic}:`;
      if (raw.indexOf(header) === 0) return raw.slice(header.length).trim();
    }
    const match = raw.match(/^\[자동 회의 \d+\/\d+\][^\n]*?:\s*/);
    return match ? raw.slice(match[0].length).trim() : raw;
  }

  function turnBadgeText(item) {
    if (!item.meeting_id) return "";
    return `회의 ${item.turn_index}/${item.max_turns}`;
  }

  function errorMessage(error) {
    if (!error) return "알 수 없는 오류가 발생했어요.";
    if (error.status === 429) return "요청이 너무 많아요. 잠시 후 다시 시도해 주세요.";
    if (error.status === 404) return "메시지를 찾지 못했어요.";
    if (error.message === "network") return "서버에 연결하지 못했어요. 잠시 후 다시 시도해 주세요.";
    return error.message || "요청을 처리하지 못했어요.";
  }

  function showToast(message) {
    const toast = $("#toast");
    toast.textContent = message;
    toast.classList.remove("hidden");
    window.clearTimeout(state.toastTimer);
    state.toastTimer = window.setTimeout(() => toast.classList.add("hidden"), 3200);
  }

  /* ------------------------------------------------------------------ */
  /* API                                                                 */
  /* ------------------------------------------------------------------ */

  async function apiRequest(path, options) {
    const opts = options || {};
    const headers = Object.assign({ "Content-Type": "application/json" }, opts.headers || {});
    if (opts.auth !== false && state.session) {
      headers.Authorization = `Bearer ${state.session.token}`;
    }
    let response;
    try {
      response = await fetch(RELAY_URL + path, Object.assign({}, opts, { headers }));
    } catch (error) {
      const networkError = new Error("network");
      throw networkError;
    }
    if (response.status === 401 && opts.auth !== false) {
      expireSession("로그인이 만료됐어요. 다시 로그인해 주세요.");
      throw new Error("unauthorized");
    }
    if (!response.ok) {
      let detail = "";
      try {
        const data = await response.json();
        detail = data && data.detail ? String(data.detail) : "";
      } catch (error) {
        /* 본문이 JSON이 아닐 수 있다 */
      }
      const apiError = new Error(detail || `HTTP ${response.status}`);
      apiError.status = response.status;
      throw apiError;
    }
    return response.json();
  }

  /* ------------------------------------------------------------------ */
  /* 로그인                                                              */
  /* ------------------------------------------------------------------ */

  function setLoginNote(text) {
    const note = $("#login-note");
    if (note) note.textContent = text;
  }

  function showLogin() {
    stopTimers();
    $("#app-screen").classList.add("hidden");
    $("#login-screen").classList.remove("hidden");
    if (!CONFIGURED) {
      $("#setup-notice").classList.remove("hidden");
      setLoginNote("config.js 설정을 마치면 Google 로그인 버튼이 나타납니다.");
    }
  }

  function expireSession(message) {
    stopTimers();
    state.session = null;
    state.feed = [];
    state.known.clear();
    storageRemove(window.sessionStorage, KEYS.session);
    closeMeetingModal();
    showLogin();
    setLoginNote(message || "다시 로그인해 주세요.");
    if (CONFIGURED) mountGoogleButton();
  }

  function bootGoogle(attempt) {
    if (!CONFIGURED) return;
    const tries = attempt || 0;
    if (window.google && window.google.accounts && window.google.accounts.id) {
      mountGoogleButton();
      return;
    }
    if (tries < 60) window.setTimeout(() => bootGoogle(tries + 1), 250);
  }

  function mountGoogleButton() {
    if (!CONFIGURED || !window.google || !window.google.accounts) return;
    try {
      if (!state.googleReady) {
        window.google.accounts.id.initialize({
          client_id: GOOGLE_CLIENT_ID,
          callback: onGoogleCredential,
          auto_select: false,
          cancel_on_tap_outside: true,
          ux_mode: "popup",
        });
        state.googleReady = true;
      }
      window.google.accounts.id.renderButton($("#google-button"), {
        type: "standard",
        theme: "filled_black",
        size: "large",
        shape: "pill",
        text: "signin_with",
        logo_alignment: "left",
        locale: "ko",
        width: 300,
      });
      setLoginNote("Google 계정으로 로그인하면 비서실이 열립니다.");
    } catch (error) {
      console.warn("[AI 비서실] Google 로그인 초기화 실패", error);
    }
  }

  async function onGoogleCredential(response) {
    if (!response || !response.credential) return;
    setLoginNote("로그인 확인 중…");
    try {
      const data = await apiRequest(
        "/api/auth/google",
        { method: "POST", body: JSON.stringify({ credential: response.credential }), auth: false }
      );
      const session = {
        token: data.session_token,
        email: data.email,
        exp: Date.now() + Number(data.expires_in || 86400) * 1000,
      };
      writeSession(KEYS.session, session);
      state.session = session;
      await enterApp();
    } catch (error) {
      setLoginNote("로그인에 실패했어요. 허용된 계정인지 확인해 주세요.");
      showToast(errorMessage(error));
    }
  }

  async function enterApp() {
    $("#login-screen").classList.add("hidden");
    $("#app-screen").classList.remove("hidden");
    $("#user-email").textContent = state.session && state.session.email ? state.session.email : "";
    applyMode();
    switchTab("office");
    try {
      await refreshOffice();
    } catch (error) {
      reportError(error);
    }
  }

  function logout() {
    expireSession("로그아웃했어요.");
    mountGoogleButton();
  }

  /* ------------------------------------------------------------------ */
  /* 탭 · 폴링                                                           */
  /* ------------------------------------------------------------------ */

  function stopTimers() {
    window.clearInterval(state.officeTimer);
    window.clearInterval(state.roomTimer);
    state.officeTimer = null;
    state.roomTimer = null;
  }

  function startOfficePolling() {
    stopTimers();
    state.officeTimer = window.setInterval(() => {
      if (!document.hidden) refreshOffice({ silent: true }).catch((error) => reportError(error, true));
    }, OFFICE_POLL_MS);
  }

  function startRoomPolling() {
    stopTimers();
    state.roomTimer = window.setInterval(() => {
      if (!document.hidden) refreshRoom({ silent: true }).catch((error) => reportError(error, true));
    }, ROOM_POLL_MS);
  }

  function switchTab(tab) {
    state.tab = tab;
    document.querySelectorAll(".tab").forEach((button) => {
      const active = button.dataset.tab === tab;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-selected", active ? "true" : "false");
    });
    $("#panel-office").classList.toggle("is-active", tab === "office");
    $("#panel-room").classList.toggle("is-active", tab === "room");

    if (tab === "office") {
      startOfficePolling();
      refreshOffice().catch((error) => reportError(error, true));
    } else {
      startRoomPolling();
      refreshRoom().catch((error) => reportError(error, true));
    }
  }

  async function refreshOffice() {
    const data = await apiRequest("/api/agent-chat/feed?limit=200");
    state.feed = Array.isArray(data.items) ? data.items : [];
    renderOffice();
    checkMeetings();
    await ackReplies();
  }

  async function refreshRoom() {
    const data = await apiRequest("/api/agent-chat/feed?limit=200");
    state.feed = Array.isArray(data.items) ? data.items : [];
    renderRoom();
    checkMeetings();
  }

  async function ackReplies() {
    if (state.acking) return;
    const ids = state.feed
      .filter((item) => item.status === "done" && item.reply && !item.acked && !state.acked.has(item.id))
      .map((item) => item.id);
    if (!ids.length) return;
    state.acking = true;
    try {
      await apiRequest("/api/muse-chat/ack", {
        method: "POST",
        body: JSON.stringify({ ids }),
      });
      ids.forEach((id) => state.acked.add(id));
    } catch (error) {
      /* ack 실패는 조용히 넘기고 다음 폴링에서 다시 시도한다 */
    } finally {
      state.acking = false;
    }
  }

  function reportError(error, silent) {
    if (error && error.message === "unauthorized") return;
    console.warn("[AI 비서실]", error);
    if (!silent) showToast(errorMessage(error));
  }

  /* ------------------------------------------------------------------ */
  /* 렌더링 공통                                                         */
  /* ------------------------------------------------------------------ */

  function isNearBottom(container) {
    return container.scrollHeight - container.scrollTop - container.clientHeight < 120;
  }

  function scrollToBottom(container) {
    container.scrollTop = container.scrollHeight;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function bubble(options) {
    const item = options.item;
    const isMe = options.side === "me";
    const wrap = el("div", isMe ? "msg me" : `msg them source-${options.source}`);

    const label = isMe ? "나" : `${SOURCE_EMOJI[options.source] || "💬"} ${SOURCE_LABEL[options.source] || "상대"}`;
    const badge = options.badge || "";
    if (label || badge) {
      const who = el("div", "msg-who");
      who.appendChild(el("span", "", label));
      if (badge) who.appendChild(el("span", "turn-badge", badge));
      wrap.appendChild(who);
    }

    wrap.appendChild(el("div", "bubble", options.text));
    const time = formatTime(options.time);
    if (time) wrap.appendChild(el("div", "msg-time", time));
    return wrap;
  }

  function relayBadge(item) {
    const target = SOURCE_LABEL[item.source] || "상대";
    const label = `🤝 회의 ${item.turn_index}/${item.max_turns} · ${target}에게 ${
      item.status === "pending" ? "전달 중" : "전달 완료"
    }`;
    const node = el("div", item.status === "pending" ? "relay-badge is-pending" : "relay-badge", label);
    return node;
  }

  function statusLine(item) {
    const target = SOURCE_LABEL[item.source] || "상대";
    const row = el("div", "status-line");
    const dots = el("span", "typing");
    dots.appendChild(el("i"));
    dots.appendChild(el("i"));
    dots.appendChild(el("i"));
    row.appendChild(dots);
    row.appendChild(el("span", "", `${target}가 답변을 준비 중 · 다음 답변을 기다려요`));
    return row;
  }

  function emptyState(text) {
    return el("div", "empty-state", text);
  }

  function pendingItems() {
    return state.feed.filter((item) => item.status === "pending");
  }

  function lastPending() {
    const pending = pendingItems();
    return pending.length ? pending[pending.length - 1] : null;
  }

  function isInstruction(item) {
    return !item.meeting_id || item.turn_index === 1;
  }

  function instructionBubble(item) {
    return bubble({
      side: "me",
      source: "web",
      text: stripTurnHeader(item),
      badge: turnBadgeText(item),
      time: item.created_at,
    });
  }

  function answerBubble(item) {
    return bubble({
      side: "them",
      source: item.source,
      text: item.reply,
      badge: turnBadgeText(item),
      time: item.replied_at,
    });
  }

  /* ------------------------------------------------------------------ */
  /* 탭 1 렌더링 — 지시 + 답변                                            */
  /* ------------------------------------------------------------------ */

  function renderOffice() {
    const container = $("#office-feed");
    const nearBottom = isNearBottom(container);
    container.textContent = "";

    const nodes = [];
    state.feed.forEach((item) => {
      if (isInstruction(item)) nodes.push(instructionBubble(item));
      if (item.reply) nodes.push(answerBubble(item));
    });

    if (!nodes.length) {
      container.appendChild(emptyState("아직 지시가 없어요.\n아래에서 첫 질문이나 회의 주제를 보내 보세요."));
    } else {
      nodes.forEach((node) => container.appendChild(node));
    }

    const pending = lastPending();
    if (pending) container.appendChild(statusLine(pending));

    if (nearBottom) scrollToBottom(container);
  }

  /* ------------------------------------------------------------------ */
  /* 탭 2 렌더링 — 전체 대화                                             */
  /* ------------------------------------------------------------------ */

  function renderRoom() {
    const container = $("#room-feed");
    const nearBottom = isNearBottom(container);
    container.textContent = "";

    const items = state.feed.filter((item) => {
      if (!state.roomClearedAt) return true;
      return timeValue(item.created_at) > state.roomClearedAt;
    });

    if (!items.length) {
      container.appendChild(
        emptyState(
          state.roomClearedAt
            ? "화면을 정리했어요.\n되돌리기로 다시 볼 수 있어요."
            : "대화가 아직 없어요.\n비서실 지시에서 첫 질문을 보내 보세요."
        )
      );
    } else {
      items.forEach((item) => {
        if (isInstruction(item)) container.appendChild(instructionBubble(item));
        else container.appendChild(relayBadge(item));
        if (item.reply) container.appendChild(answerBubble(item));
      });
      const pending = lastPending();
      if (pending) container.appendChild(statusLine(pending));
    }

    updateRoomButtons();
    if (nearBottom) scrollToBottom(container);
  }

  function updateRoomButtons() {
    const visible = state.feed.length > 0;
    $("#room-clear").disabled = !visible || Boolean(state.roomClearedAt);
    $("#room-restore").disabled = !state.roomClearedAt;
  }

  /* ------------------------------------------------------------------ */
  /* 회의 종료 팝업                                                      */
  /* ------------------------------------------------------------------ */

  function markShown(meetingId) {
    state.shown.add(meetingId);
    state.watch.delete(meetingId);
    state.known.set(meetingId, true);
    const shownList = Array.from(state.shown).slice(-100);
    state.shown = new Set(shownList);
    writeLocal(KEYS.shown, shownList);
    writeLocal(KEYS.watch, Array.from(state.watch).slice(-50));
  }

  function checkMeetings() {
    const groups = new Map();
    state.feed.forEach((item) => {
      if (!item.meeting_id) return;
      const group = groups.get(item.meeting_id) || { max: 0, items: [] };
      group.items.push(item);
      group.max = Math.max(group.max, Number(item.max_turns) || 0);
      groups.set(item.meeting_id, group);
    });

    const candidates = [];
    groups.forEach((group, meetingId) => {
      const last = group.items.find(
        (item) => item.turn_index === group.max && item.status === "done" && item.reply
      );
      const complete = Boolean(last);
      const known = state.known.has(meetingId);
      const alreadyComplete = state.known.get(meetingId) === true;

      if (!complete) {
        state.known.set(meetingId, false);
        return;
      }
      if (state.shown.has(meetingId)) {
        state.known.set(meetingId, true);
        return;
      }
      if (alreadyComplete) return;
      if (!known && !state.watch.has(meetingId)) {
        // 앱을 열기 전에 이미 끝난 회의는 팝업 대신 피드로만 보여 준다.
        markShown(meetingId);
        return;
      }
      candidates.push(last);
    });

    if (!state.modalOpen && candidates.length) {
      showMeetingModal(candidates[0]);
    }
  }

  function showMeetingModal(lastItem) {
    const group = state.feed.filter((item) => item.meeting_id === lastItem.meeting_id);
    const first = group.find((item) => item.turn_index === 1) || group[0] || lastItem;
    const topic = lastItem.topic || stripTurnHeader(first) || "회의";

    $("#modal-topic").textContent = topic;
    $("#modal-turns").textContent = `총 ${lastItem.max_turns}턴 · 메타 뮤즈 ↔ 피클AI`;
    $("#modal-summary").textContent = lastItem.reply || "";

    const modal = $("#meeting-modal");
    modal.classList.remove("hidden");
    state.modalOpen = true;
    markShown(lastItem.meeting_id);
    const okButton = $("#modal-ok");
    if (okButton) okButton.focus();
  }

  function closeMeetingModal() {
    $("#meeting-modal").classList.add("hidden");
    state.modalOpen = false;
  }

  /* ------------------------------------------------------------------ */
  /* 입력창                                                              */
  /* ------------------------------------------------------------------ */

  function applyMode() {
    document.querySelectorAll(".mode-button").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.mode === state.mode);
    });
    document.querySelectorAll(".pill").forEach((button) => {
      button.classList.toggle("is-active", Number(button.dataset.turns) === state.turns);
    });
    $("#turn-pills").classList.toggle("hidden", state.mode !== "meeting");
    $("#target-select").classList.toggle("hidden", state.mode === "meeting");

    const hint = $("#mode-hint");
    const input = $("#message-input");
    if (state.mode === "meeting") {
      hint.textContent = `🤝 ${state.turns}턴 자동 회의 · 메타 뮤즈 기획 → 피클AI 검토 → 결론·실행안 도출`;
      input.placeholder = "회의 주제를 입력하세요 (예: 12월 쌀먹 루틴 자동화)";
    } else {
      hint.textContent = "💬 한 번 묻고 한 번 답해요.";
      input.placeholder = "예: 내일 일정 정리해 줘";
    }
  }

  function setMode(mode) {
    state.mode = mode === "meeting" ? "meeting" : "single";
    writeSession(KEYS.mode, state.mode);
    applyMode();
    $("#message-input").focus();
  }

  function setTurns(turns) {
    const value = Number(turns);
    state.turns = MEETING_TURNS.indexOf(value) >= 0 ? value : DEFAULT_TURNS;
    writeSession(KEYS.turns, state.turns);
    applyMode();
  }

  function autoGrow(input) {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 118)}px`;
  }

  async function sendMessage(event) {
    if (event) event.preventDefault();
    if (state.sending) return;
    const input = $("#message-input");
    const message = input.value.trim();
    if (!message) {
      input.focus();
      return;
    }

    const meeting = state.mode === "meeting";
    const payload = {
      message,
      source: meeting ? "agent-room" : state.target,
      meeting_turns: meeting ? state.turns : 1,
    };

    const button = $("#send-button");
    state.sending = true;
    button.disabled = true;
    button.textContent = "전달 중";

    try {
      const data = await apiRequest("/api/muse-chat/send", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      input.value = "";
      autoGrow(input);
      if (data && data.meeting_id) {
        state.watch.add(data.meeting_id);
        writeLocal(KEYS.watch, Array.from(state.watch).slice(-50));
      }
      await refreshOffice();
      scrollToBottom($("#office-feed"));
    } catch (error) {
      reportError(error);
    } finally {
      state.sending = false;
      button.disabled = false;
      button.textContent = "전달";
      input.focus();
    }
  }

  /* ------------------------------------------------------------------ */
  /* 이벤트 연결                                                         */
  /* ------------------------------------------------------------------ */

  function bindEvents() {
    document.querySelectorAll(".tab").forEach((button) => {
      button.addEventListener("click", () => switchTab(button.dataset.tab));
    });

    document.querySelectorAll(".mode-button").forEach((button) => {
      button.addEventListener("click", () => setMode(button.dataset.mode));
    });

    document.querySelectorAll(".pill").forEach((button) => {
      button.addEventListener("click", () => setTurns(button.dataset.turns));
    });

    $("#target-select").addEventListener("change", (event) => {
      state.target = event.target.value === "pickle" ? "pickle" : "agent-room";
      writeSession(KEYS.target, state.target);
    });

    $("#composer").addEventListener("submit", sendMessage);

    const input = $("#message-input");
    input.addEventListener("input", () => autoGrow(input));
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        sendMessage();
      }
    });

    $("#logout-button").addEventListener("click", logout);

    $("#room-clear").addEventListener("click", () => {
      state.roomClearedAt = Date.now();
      renderRoom();
      showToast("화면을 정리했어요. 되돌리기로 복원할 수 있어요.");
    });

    $("#room-restore").addEventListener("click", () => {
      state.roomClearedAt = 0;
      renderRoom();
    });

    $("#modal-close").addEventListener("click", closeMeetingModal);
    $("#modal-ok").addEventListener("click", closeMeetingModal);
    $("#meeting-modal").addEventListener("click", (event) => {
      if (event.target === $("#meeting-modal")) closeMeetingModal();
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && state.modalOpen) closeMeetingModal();
    });

    document.addEventListener("visibilitychange", () => {
      if (document.hidden || !state.session) return;
      if (state.tab === "office") refreshOffice().catch((error) => reportError(error, true));
      else refreshRoom().catch((error) => reportError(error, true));
    });
  }

  /* ------------------------------------------------------------------ */
  /* 시작                                                                */
  /* ------------------------------------------------------------------ */

  function init() {
    state.mode = readSession(KEYS.mode, "single") === "meeting" ? "meeting" : "single";
    const storedTurns = Number(readSession(KEYS.turns, DEFAULT_TURNS));
    state.turns = MEETING_TURNS.indexOf(storedTurns) >= 0 ? storedTurns : DEFAULT_TURNS;

    const storedTarget = readSession(KEYS.target, "agent-room");
    state.target = storedTarget === "pickle" ? "pickle" : "agent-room";
    const targetSelect = $("#target-select");
    if (targetSelect) targetSelect.value = state.target;

    state.shown = new Set(readLocal(KEYS.shown, []));
    state.watch = new Set(readLocal(KEYS.watch, []));

    applyMode();
    bindEvents();

    const session = readSession(KEYS.session, null);
    if (session && session.token && Number(session.exp) > Date.now() + 5000) {
      state.session = session;
      enterApp();
    } else {
      storageRemove(window.sessionStorage, KEYS.session);
      showLogin();
      bootGoogle();
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
