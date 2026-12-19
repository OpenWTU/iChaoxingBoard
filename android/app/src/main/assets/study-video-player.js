(function () {
  'use strict';
  var cfg = window.__STUDY_VIDEO_CFG__ || {};
  var bridge = window.StudyBridge;
  var bridgeNonce = (typeof __STUDY_BRIDGE_NONCE__ !== 'undefined') ? String(__STUDY_BRIDGE_NONCE__) : '';
  if (!bridge || typeof bridge.post !== 'function') return;
  if (window.__STUDY_VIDEO_STARTED__) return;
  window.__STUDY_VIDEO_STARTED__ = true;

  var requestId = String(cfg.requestId || '');
  var objectId = String(cfg.objectId || '');
  var speed = Number(cfg.speed) || 1;
  if (speed < 0.5) speed = 0.5;
  if (speed > 4) speed = 4;
  var mode = cfg.mode === 'direct' ? 'direct' : 'frame';

  var finished = false;
  var passed = false;
  var video = null;
  var lastPercent = -1;
  var lastProgressAt = 0;
  var duration = 0;
  var currentTime = 0;
  var maxCurrent = 0;
  var lastAdvanceAt = 0;
  var startedAt = 0;
  var endedAt = 0;
  var lastPausedResumeAt = 0;
  var lastReportText = '';
  var tickTimer = 0;
  // 播放停滞恢复策略：30 秒无进展开始自动恢复，持续 3 分钟仍无进展则上报 stalled 交给原生侧重载章节页。
  var STALL_SOFT_MS = 30000;
  var STALL_REPORT_MS = 180000;
  var RECOVER_INTERVAL_MS = 10000;
  var RECOVER_REPORT_MS = 30000;
  var lastRecoverAt = 0;
  var lastRecoverReportAt = 0;
  var lastQuizPostedAt = 0;
  var lastQuizKey = '';
  // 发现阶段状态：由原生 keepAlive 调用的 discoverTick 推进，不依赖可能被后台冻结的页面定时器。
  var discoverPhase = 'boot'; // boot | waitVideo | playing
  var scanDeadlineAt = 0;
  var videoDeadlineAt = 0;
  var videoDocRef = null;
  var videoWinRef = null;
  var notFoundPosted = false;

  // 把页面可见性伪造成「可见」，并忽略 visibilitychange，防止隐藏 WebView 里的播放器自行暂停。
  function patchVisibility(doc, win) {
    try {
      if (!doc || doc.__studyVisiblePatched) return;
      doc.__studyVisiblePatched = true;
      var def = function (prop, val) {
        try { Object.defineProperty(doc, prop, { get: function () { return val; }, configurable: true }); } catch (e) { /* ignore */ }
      };
      def('hidden', false);
      def('visibilityState', 'visible');
      def('webkitHidden', false);
      def('webkitVisibilityState', 'visible');
      try { doc.hasFocus = function () { return true; }; } catch (e) { /* ignore */ }
      try {
        var ET = win && win.EventTarget;
        var proto = ET && ET.prototype;
        if (proto && proto.addEventListener && !proto.__studyAddWrapped) {
          var origAdd = proto.addEventListener;
          proto.addEventListener = function (type) {
            if (type === 'visibilitychange' || type === 'webkitvisibilitychange') return;
            return origAdd.apply(this, arguments);
          };
          proto.__studyAddWrapped = true;
        }
      } catch (e) { /* ignore */ }
      try {
        var realHiddenDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
        var realStateDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState');
        var realHasFocus = Document.prototype.hasFocus;
        win.__studyRealBackground = function () {
          try {
            return (realStateDesc && realStateDesc.get ? realStateDesc.get.call(win.document) !== 'visible' : false) ||
              (realHiddenDesc && realHiddenDesc.get ? !!realHiddenDesc.get.call(win.document) : false) ||
              (realHasFocus && typeof realHasFocus.call === 'function' ? !realHasFocus.call(win.document) : false);
          } catch (e) { return false; }
        };
        var blocked = ['blur', 'visibilitychange', 'webkitvisibilitychange', 'pagehide', 'freeze'];
        for (var bi = 0; bi < blocked.length; bi++) {
          (function (type) {
            win.addEventListener(type, function (e) {
              try { if (win.__studyRealBackground() && !findVideoQuiz()) e.stopImmediatePropagation(); } catch (err) {}
            }, true);
            try { doc.addEventListener(type, function (e) {
              try { if (win.__studyRealBackground() && !findVideoQuiz()) e.stopImmediatePropagation(); } catch (err) {}
            }, true); } catch (err) {}
          })(blocked[bi]);
        }
        var MediaProto = win.HTMLMediaElement && win.HTMLMediaElement.prototype;
        if (MediaProto && MediaProto.pause && !win.__studyPausePatched) {
          win.__studyPausePatched = true;
          var origPause = MediaProto.pause;
          MediaProto.pause = function () {
            try {
              var nearEnd = isFinite(this.duration) && this.currentTime >= this.duration - 0.6;
              if (!this.ended && !nearEnd && win.__studyRealBackground && win.__studyRealBackground() && !findVideoQuiz()) return;
            } catch (e) {}
            return origPause.apply(this, arguments);
          };
        }
      } catch (e) { /* ignore */ }
    } catch (e) { /* ignore */ }
  }
  patchVisibility(document, window);

  // ---------- 视频弹题 / 反爬 / 真实回跳检测（只做页面事实判断，不盲选） ----------
  function pageDocs(win, depth) {
    if (!win || (depth || 0) > 4) return [];
    var out = [];
    var d = null;
    try { d = win.document; } catch (e) { return out; }
    if (!d) return out;
    out.push(d);
    var frames = [];
    try { frames = d.querySelectorAll('iframe,frame'); } catch (e) {}
    for (var i = 0; i < frames.length; i++) {
      try { if (frames[i].contentWindow) out = out.concat(pageDocs(frames[i].contentWindow, (depth || 0) + 1)); } catch (e) {}
    }
    return out;
  }
  function pageVisible(el) {
    try {
      var r = el.getBoundingClientRect();
      var cs = (el.ownerDocument.defaultView || window).getComputedStyle(el);
      return r.width > 1 && r.height > 1 && cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) !== 0;
    } catch (e) { return false; }
  }
  function pageText(el) { return String((el && (el.innerText || el.textContent)) || '').replace(/\s+/g, ' ').trim(); }
  var QUIZ_ROOTS = ['.ans-videoquiz', '.videoquiz', '.ans-videosquiz', '[class*="videoquiz"]', '[id*="videoquiz"]'];
  var QUIZ_OPTIONS = ['.ans-videoquiz-opt', '.ans-videosquiz-opt', '.ans-videoquiz-opts li', '.topic-answer li', '.answerList li', '.answer-list li', '.singleQuestion li', '.marking_wrap li', 'input[type=radio]', 'input[type=checkbox]'];
  var QUIZ_SUBMITS = ['#videoquiz-submit', '.ans-videoquiz-submit', '.ans-videosquiz-submit', '.videoquiz-submit', '.submitBtn', '.tijiao'];
  var QUIZ_CONTINUES = ['#videoquiz-continue', '.ans-videoquiz-continue', '.videoquiz-continue', '.ans-videoannotation .continueLearn', '.continueLearn'];
  function findVideoQuiz() {
    var docs = pageDocs(window, 0);
    try { docs = docs.concat(pageDocs(window.top, 0)); } catch (e) {}
    var seen = [];
    for (var di = 0; di < docs.length; di++) {
      var doc = docs[di];
      if (!doc || seen.indexOf(doc) >= 0) continue;
      seen.push(doc);
      for (var ri = 0; ri < QUIZ_ROOTS.length; ri++) {
        var roots = [];
        try { roots = doc.querySelectorAll(QUIZ_ROOTS[ri]); } catch (e) { continue; }
        for (var r = 0; r < roots.length; r++) {
          var root = roots[r];
          if (!pageVisible(root)) continue;
          var opts = [];
          for (var oi = 0; oi < QUIZ_OPTIONS.length && !opts.length; oi++) {
            var found = [];
            try { found = root.querySelectorAll(QUIZ_OPTIONS[oi]); } catch (e) {}
            for (var i = 0; i < found.length; i++) {
              var el = found[i];
              if (!pageVisible(el)) continue;
              var text = pageText(el);
              if (!text && el.closest) { var label = el.closest('label'); text = pageText(label); }
              if (text && opts.indexOf(text) < 0) opts.push(text);
            }
          }
          if (!opts.length) continue;
          var title = root.querySelector('.ans-videoquiz-title, .videoquiz-title, .ans-videoquiz-topic, .topic-title, .title');
          var stem = pageText(title || root).slice(0, 1000);
          var multiple = root.querySelectorAll('input[type=checkbox]').length > 0 || !!root.querySelector('[class*="multiple"]');
          return { doc: doc, root: root, stem: stem, options: opts.slice(0, 12), multiple: multiple };
        }
      }
    }
    return null;
  }
  function findAntispiderMessage() {
    var docs = pageDocs(window, 0);
    try { docs = docs.concat(pageDocs(window.top, 0)); } catch (e) {}
    for (var i = 0; i < docs.length; i++) {
      try {
        var u = String((docs[i].defaultView && docs[i].defaultView.location.href) || '');
        if (/antispiderShowVerify|processVerify|verifyCode|captcha|\/verify\b/i.test(u)) return '页面跳转到验证/反爬地址：' + u.slice(0, 120);
        var body = String((docs[i].body && docs[i].body.innerText) || '');
        if (/(操作异常|检测到异常|访问过于频繁)/.test(body) && /(验证码|安全验证|滑块|请完成验证)/.test(body)) return '页面出现操作异常/验证码提示，需要人工处理';
        if (/chapterVideoFaceQrMaskDiv/.test(body) || (/(人脸核验|人脸验证|人脸识别)/.test(body) && /(二维码|扫码)/.test(body))) return '页面出现人脸核验/扫码验证，需要人工处理';
      } catch (e) {}
    }
    return '';
  }
  /** 找当前验证页地址；优先 iframe 内的验证地址，其次顶层页面。 */
  function currentVerifyUrl() {
    var docs = pageDocs(window, 0);
    for (var i = 0; i < docs.length; i++) {
      try {
        var u = String((docs[i].defaultView && docs[i].defaultView.location.href) || '');
        if (/antispiderShowVerify|processVerify|verifyCode|captcha|\/verify\b/i.test(u)) return u;
      } catch (e) {}
    }
    try {
      var top = String(location.href || '');
      if (/antispiderShowVerify|processVerify|verifyCode|captcha|\/verify\b/i.test(top)) return top;
      return top;
    } catch (e) {}
    return '';
  }
  /** 风控/验证页不是任务失败：上报原生层，由后端创建验证会话并弹窗，完成后自动续跑。 */
  function reportVerification(message) {
    if (finished) return;
    finished = true;
    try { if (tickTimer) clearTimeout(tickTimer); } catch (e) {}
    tickTimer = 0;
    try { window.__studyVideoTick = null; } catch (e) {}
    post({
      event: 'verification',
      requestId: requestId,
      url: currentVerifyUrl(),
      pageUrl: (function () { try { return String(location.href || ''); } catch (e) { return ''; } })(),
      message: String(message || '学习通要求完成安全验证，请在弹窗中完成验证')
    });
  }

  function clickQuizContinue() {
    var docs = pageDocs(window, 0);
    try { docs = docs.concat(pageDocs(window.top, 0)); } catch (e) {}
    for (var di = 0; di < docs.length; di++) {
      for (var i = 0; i < QUIZ_CONTINUES.length; i++) {
        var list = [];
        try { list = docs[di].querySelectorAll(QUIZ_CONTINUES[i]); } catch (e) {}
        for (var j = 0; j < list.length; j++) if (pageVisible(list[j])) { try { list[j].click(); return true; } catch (e) {} }
      }
    }
    return false;
  }
  window.__studyApplyQuizAnswer = function (answer) {
    var quiz = findVideoQuiz();
    if (!quiz) return false;
    var opts = [];
    for (var oi = 0; oi < QUIZ_OPTIONS.length && !opts.length; oi++) {
      var found = [];
      try { found = quiz.root.querySelectorAll(QUIZ_OPTIONS[oi]); } catch (e) {}
      for (var i = 0; i < found.length; i++) if (pageVisible(found[i])) opts.push(found[i]);
    }
    var ans = String(answer || '').toUpperCase();
    var letters = [];
    for (var k = 0; k < ans.length; k++) if (ans[k] >= 'A' && ans[k] <= 'Z' && letters.indexOf(ans[k]) < 0) letters.push(ans[k]);
    var picked = 0;
    if (ans === 'TRUE' || ans === 'FALSE') {
      var want = ans === 'TRUE' ? /对|正确|是|√|true/i : /错|错误|否|×|false/i;
      for (var j = 0; j < opts.length; j++) if (want.test(pageText(opts[j]))) { opts[j].click(); picked++; break; }
    } else {
      for (var li = 0; li < letters.length; li++) {
        var idx = letters[li].charCodeAt(0) - 65;
        if (!opts[idx]) continue;
        var input = opts[idx].querySelector ? opts[idx].querySelector('input[type=radio],input[type=checkbox]') : null;
        (input || opts[idx]).click(); picked++;
      }
    }
    if (!picked) return false;
    var submit = null;
    for (var si = 0; si < QUIZ_SUBMITS.length && !submit; si++) {
      var list = [];
      try { list = quiz.doc.querySelectorAll(QUIZ_SUBMITS[si]); } catch (e) {}
      for (var sj = 0; sj < list.length; sj++) if (pageVisible(list[sj])) { submit = list[sj]; break; }
    }
    if (submit) { try { submit.click(); } catch (e) {} }
    setTimeout(clickQuizContinue, 900);
    setTimeout(clickQuizContinue, 2200);
    lastQuizPostedAt = 0;
    lastQuizKey = '';
    return true;
  };

  function scheduleTick() {
    if (finished || tickTimer) return;
    tickTimer = setTimeout(function () { tickTimer = 0; tick(); }, 1000);
  }

  function post(obj) {
    try { bridge.post(JSON.stringify(obj), bridgeNonce); } catch (e) { /* ignore */ }
  }

  function finish(obj) {
    if (finished) return;
    finished = true;
    try { if (tickTimer) clearTimeout(tickTimer); } catch (e) { /* ignore */ }
    tickTimer = 0;
    try { window.__studyVideoTick = null; } catch (e) { /* ignore */ }
    obj.requestId = requestId;
    post(obj);
  }

  function fail(message, extra) {
    var payload = { event: 'failed', passed: false, message: String(message || '播放失败') };
    if (extra) {
      for (var k in extra) {
        if (Object.prototype.hasOwnProperty.call(extra, k)) payload[k] = extra[k];
      }
    }
    finish(payload);
  }

  function sendProgress(pct, cur, dur) {
    post({
      event: 'progress',
      requestId: requestId,
      percent: Math.max(0, Math.min(100, pct)),
      currentTime: cur || 0,
      duration: dur || 0
    });
  }

  function isLoginPage() {
    try {
      var h = String(location.hostname || '').toLowerCase();
      if (h.indexOf('passport') >= 0) return true;
      var title = String(document.title || '');
      if (title && title.indexOf('登录') >= 0 && h.indexOf('chaoxing') >= 0) return true;
    } catch (e) { /* ignore */ }
    return false;
  }

  function failLogin() {
    fail('学习通登录已失效（页面跳转到登录页），请重新登录后再试');
  }

  function onReport(text) {
    if (!text) return;
    lastReportText = String(text).slice(0, 200);
    try {
      var json = JSON.parse(String(text));
      if (json && (json.isPassed === true || json.pass === true)) {
        passed = true;
      }
    } catch (e) { /* 非 JSON 响应忽略 */ }
  }

  /** 在视频 iframe 的 window 上挂 XHR / fetch 钩子，捕获播放器原生上报响应。 */
  function hookNetwork(w) {
    if (!w || w.__studyVideoHooked) return;
    w.__studyVideoHooked = true;
    try {
      var XHR = w.XMLHttpRequest;
      if (XHR && XHR.prototype) {
        var origOpen = XHR.prototype.open;
        var origSend = XHR.prototype.send;
        XHR.prototype.open = function (method, url) {
          try { this.__studyUrl = String(url || ''); } catch (e) { /* ignore */ }
          return origOpen.apply(this, arguments);
        };
        XHR.prototype.send = function () {
          var xhr = this;
          try {
            xhr.addEventListener('load', function () {
              try {
                var url = String(xhr.responseURL || xhr.__studyUrl || '');
                if (url.indexOf('/multimedia/log') >= 0) onReport(xhr.responseText);
              } catch (e) { /* ignore */ }
            });
          } catch (e) { /* ignore */ }
          return origSend.apply(this, arguments);
        };
      }
    } catch (e) { /* ignore */ }
    try {
      if (typeof w.fetch === 'function') {
        var origFetch = w.fetch;
        w.fetch = function (input, init) {
          var p = origFetch.apply(this, arguments);
          try {
            p.then(function (resp) {
              try {
                var url = String((resp && resp.url) || (typeof input === 'string' ? input : (input && input.url)) || '');
                if (url.indexOf('/multimedia/log') >= 0 && resp && typeof resp.clone === 'function') {
                  resp.clone().text().then(onReport).catch(function () {});
                }
              } catch (e) { /* ignore */ }
            }).catch(function () {});
          } catch (e) { /* ignore */ }
          return p;
        };
      }
    } catch (e) { /* ignore */ }
  }

  function findTargetFrame() {
    var frames = document.querySelectorAll('iframe');
    for (var i = 0; i < frames.length; i++) {
      var f = frames[i];
      var raw = f.getAttribute('data');
      if (raw) {
        try {
          var d = JSON.parse(raw);
          if (String(d.objectid) === objectId) return f;
        } catch (e) { /* ignore */ }
      }
      try {
        var src = String(f.getAttribute('src') || '');
        if (objectId && (src.indexOf('objectid=' + objectId) >= 0 || src.indexOf('objectId=' + objectId) >= 0)) return f;
      } catch (e) { /* ignore */ }
    }
    return null;
  }

  function scanFrame(deadline) {
    if (finished) return;
    if (isLoginPage()) { failLogin(); return; }
    var anti = findAntispiderMessage();
    if (anti) { reportVerification(anti); return; }
    var frame = findTargetFrame();
    if (frame) {
      onFrameFound(frame);
      return;
    }
    if (Date.now() > deadline) {
      post({ event: 'notfound', requestId: requestId });
      return;
    }
    setTimeout(function () { scanFrame(deadline); }, 500);
  }

  function onFrameFound(frame) {
    if (finished) return;
    var w = null;
    var d = null;
    try { w = frame.contentWindow; } catch (e) { /* ignore */ }
    try { d = frame.contentDocument || (w && w.document); } catch (e) { /* ignore */ }
    if (!d) {
      var src = '';
      try { src = String(frame.getAttribute('src') || frame.src || ''); } catch (e) { /* ignore */ }
      if (src && src.indexOf('http') === 0) {
        finish({ event: 'direct', requestId: requestId, url: src });
      } else {
        fail('无法访问视频页面（跨域限制）');
      }
      return;
    }
    waitForVideo(d, w || d.defaultView || window, Date.now() + 20000);
  }

  function waitForVideo(doc, win, deadline) {
    if (finished) return;
    if (isLoginPage()) { failLogin(); return; }
    var v = null;
    try { v = doc.querySelector('video'); } catch (e) { /* ignore */ }
    if (v) {
      beginPlay(v, win, doc);
      return;
    }
    if (Date.now() > deadline) {
      fail('视频播放器未加载（未找到 video 元素）');
      return;
    }
    setTimeout(function () { waitForVideo(doc, win, deadline); }, 500);
  }

  function beginPlay(v, win, doc) {
    if (finished) return;
    video = v;
    patchVisibility(doc || (win && win.document), win);
    hookNetwork(win);
    // 也钩住顶层窗口，防止播放器从顶层发起上报。
    try { if (win !== window) hookNetwork(window); } catch (e) { /* ignore */ }
    startedAt = Date.now();
    lastAdvanceAt = startedAt;
    try { v.muted = true; v.volume = 0; v.defaultMuted = true; } catch (e) { /* ignore */ }
    try { v.playbackRate = speed; } catch (e) { /* ignore */ }
    try {
      var p = v.play();
      if (p && typeof p.catch === 'function') {
        p.catch(function () { /* tick 会持续尝试恢复播放 */ });
      }
    } catch (e) { /* ignore */ }
    post({
      event: 'started',
      requestId: requestId,
      duration: (typeof v.duration === 'number' && isFinite(v.duration) && v.duration > 0) ? v.duration : 0
    });
    // 原生侧通过 evaluateJavascript 调 nativeTick，绕过隐藏页面的定时器节流。
    discoverPhase = 'playing';
    window.__studyVideoTick = nativeTick;
    scheduleTick();
  }

  function tick() {
    if (finished) return;
    if (isLoginPage()) { failLogin(); return; }
    var anti = findAntispiderMessage();
    if (anti) { reportVerification(anti); return; }
    var quiz = findVideoQuiz();
    if (quiz) {
      var qkey = quiz.stem + '|' + quiz.options.join('|') + '|' + quiz.multiple;
      var qnow = Date.now();
      if (quiz.doc && quiz.doc.defaultView) {
        try { quiz.root.scrollIntoView({ block: 'center' }); } catch (e) {}
      }
      if (qkey !== lastQuizKey || qnow - lastQuizPostedAt > 5000) {
        lastQuizKey = qkey;
        lastQuizPostedAt = qnow;
        post({ event: 'quiz', stem: quiz.stem, options: quiz.options, multiple: quiz.multiple });
      }
      if (video) { try { if (!video.paused) video.pause(); } catch (e) {} }
      scheduleTick();
      return;
    }
    var v = video;
    if (!v) {
      fail('视频元素丢失');
      return;
    }
    var cur = Number(v.currentTime) || 0;
    var dur = (typeof v.duration === 'number' && isFinite(v.duration) && v.duration > 0) ? v.duration : 0;
    if (dur > 0) duration = dur;
    currentTime = cur;
    if (cur > maxCurrent + 0.25) {
      maxCurrent = cur;
      lastAdvanceAt = Date.now();
    }
    var paused = !!v.paused;
    var ended = !!v.ended;
    var now = Date.now();

    if (duration > 0) {
      var pct = Math.max(0, Math.min(100, (cur / duration) * 100));
      var pctFloor = Math.floor(pct);
      if (pctFloor !== lastPercent || now - lastProgressAt > 5000) {
        lastPercent = pctFloor;
        lastProgressAt = now;
        sendProgress(pct, cur, duration);
      }
    }

    if (passed) {
      finish({
        event: 'passed',
        passed: true,
        requestId: requestId,
        playedTo: Math.round(cur),
        duration: Math.round(duration),
        message: '应用内浏览器真实播放已通过'
      });
      return;
    }

    if (v.error) {
      fail('视频播放出错（code=' + (v.error.code || 'unknown') + '）', { currentTime: cur, duration: duration });
      return;
    }

    if (!paused) {
      if (speed !== 1 && Math.abs((Number(v.playbackRate) || 1) - speed) > 0.01) {
        try { v.playbackRate = speed; } catch (e) { /* ignore */ }
      }
    } else if (!ended && now - lastPausedResumeAt > 5000) {
      lastPausedResumeAt = now;
      try {
        v.muted = true;
        var pr = v.play();
        if (pr && typeof pr.catch === 'function') pr.catch(function () {});
      } catch (e) { /* ignore */ }
    }

    // 停滞（暂停 / 缓冲卡住 / 播放无响应）：先自动尝试恢复，持续 3 分钟仍无进展才交给原生侧重载章节页。
    if (!ended && maxCurrent > 0 && now - lastAdvanceAt > STALL_SOFT_MS) {
      var stalledFor = now - lastAdvanceAt;
      var readyState = Number(v.readyState) || 0;
      var reason = paused ? 'paused' : (readyState < 3 ? 'buffering' : 'unresponsive');
      if (now - lastRecoverAt > RECOVER_INTERVAL_MS) {
        lastRecoverAt = now;
        try {
          v.muted = true;
          v.volume = 0;
          v.defaultMuted = true;
        } catch (e) { /* ignore */ }
        try {
          if (paused || readyState < 3) {
            var pr2 = v.play();
            if (pr2 && typeof pr2.catch === 'function') pr2.catch(function () {});
          }
          // 缓冲卡住或媒体管线疑似停滞：轻微回退触发重新缓冲/解码器恢复（只回退不前进，避免误判为有效进度）。
          if (cur > 0.1) v.currentTime = Math.max(0, cur - 0.05);
          if (!paused && readyState >= 3) {
            var pr3 = v.play();
            if (pr3 && typeof pr3.catch === 'function') pr3.catch(function () {});
          }
        } catch (e) { /* ignore */ }
      }
      if (now - lastRecoverReportAt > RECOVER_REPORT_MS) {
        lastRecoverReportAt = now;
        var label = reason === 'paused' ? '被暂停' : (reason === 'buffering' ? '缓冲卡住' : '播放无响应');
        post({
          event: 'recovering',
          requestId: requestId,
          message: '视频播放停顿（' + label + '，停在 ' + Math.round(cur) + '/' + Math.round(duration) + ' 秒），正在自动尝试恢复'
        });
      }
      if (stalledFor > STALL_REPORT_MS) {
        finish({
          event: 'stalled',
          requestId: requestId,
          reason: reason,
          currentTime: cur,
          duration: duration,
          playedTo: maxCurrent,
          message: '视频播放停滞（停在 ' + Math.round(cur) + '/' + Math.round(duration) + ' 秒）'
        });
        return;
      }
    }

    if (ended) {
      if (!endedAt) endedAt = now;
      if (now - endedAt > 30000) {
        fail('视频播放结束但学习通未确认通过（' + Math.round(cur) + '/' + Math.round(duration) + ' 秒）' + (lastReportText ? '：' + lastReportText : '（未捕获到任何 /multimedia/log 上报响应）'), { currentTime: cur, duration: duration });
        return;
      }
    }

    var maxWait = Math.max(120000, duration > 0 ? Math.round(((duration * 1.06) / speed) * 1000) + 90000 : 180000);
    if (now - startedAt > maxWait) {
      fail('应用内浏览器播放超时（已播放 ' + Math.round(cur) + '/' + Math.round(duration) + ' 秒）' + (lastReportText ? '：' + lastReportText : '') + '；若刚切到后台，请回到课序允许后台运行（忽略电池优化/自启动）后重试', { currentTime: cur, duration: duration });
      return;
    }

    scheduleTick();
  }

  /** 发现视频：每次由原生 keepAlive（1.2 秒）驱动，不依赖 setTimeout；普通页面也会由 boot 主动推进。 */
  function discoverTick() {
    if (finished) return;
    if (isLoginPage()) { failLogin(); return; }
    try {
      var anti = findAntispiderMessage();
      if (anti) { reportVerification(anti); return; }
    } catch (e) { /* ignore */ }
    var now = Date.now();
    if (discoverPhase === 'boot') {
      if (mode === 'direct') {
        videoDocRef = document;
        videoWinRef = window;
        discoverPhase = 'waitVideo';
        videoDeadlineAt = now + 20000;
      } else {
        var frame = findTargetFrame();
        if (!frame) {
          if (!scanDeadlineAt) scanDeadlineAt = now + 8000;
          if (now > scanDeadlineAt && !notFoundPosted) {
            notFoundPosted = true;
            finished = true;
            try { if (tickTimer) clearTimeout(tickTimer); } catch (e) {}
            tickTimer = 0;
            post({ event: 'notfound', requestId: requestId });
          }
          return;
        }
        var w = null, d = null;
        try { w = frame.contentWindow; } catch (e) { /* ignore */ }
        try { d = frame.contentDocument || (w && w.document); } catch (e) { /* ignore */ }
        if (!d) {
          var src = '';
          try { src = String(frame.getAttribute('src') || frame.src || ''); } catch (e) { /* ignore */ }
          if (src && src.indexOf('http') === 0) {
            finish({ event: 'direct', requestId: requestId, url: src });
          } else {
            fail('无法访问视频页面（跨域限制）');
          }
          return;
        }
        videoDocRef = d;
        videoWinRef = w || d.defaultView || window;
        discoverPhase = 'waitVideo';
        videoDeadlineAt = now + 20000;
      }
    }
    if (discoverPhase === 'waitVideo') {
      var v = null;
      try { v = videoDocRef.querySelector('video'); } catch (e) { v = null; }
      if (v) {
        discoverPhase = 'playing';
        beginPlay(v, videoWinRef, videoDocRef);
        return;
      }
      if (now > videoDeadlineAt) {
        fail('视频播放器未加载（未找到 video 元素）');
      }
    }
  }

  function nativeTick() {
    if (finished) return;
    if (discoverPhase === 'playing') { tick(); return; }
    discoverTick();
  }

  function boot() {
    if (finished) return;
    // 先挂上原生可调用的 tick：即使页面被后台冻结、setTimeout 不执行，也能继续找 iframe / 切分页 / 播放。
    window.__studyVideoTick = nativeTick;
    discoverTick();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, false);
  } else {
    boot();
  }
})();
