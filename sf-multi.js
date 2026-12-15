// sf-multi.js

// ---- 覆盤修正：妙著（Brilliant）的「犧牲子力」判斷 ----
// 原本只看引擎預測變化的前 3 手，會在交換進行到一半時就停下來，
// 把「被吃後馬上吃回來」誤判成犧牲（例如黑方 O-O 被標成妙著）。
// 這裡改成看完整變化，並略過結尾尚未完成的吃子。
(function () {
  if (typeof calcNetSacrificeLoss !== 'function') return;

  window.calcNetSacrificeLoss = function (beforeState, playedMove, afterState, replyPvUciList, mover) {
    var opp = mover === 'w' ? 'b' : 'w';
    var plies = [];

    if (playedMove && (playedMove.captured || playedMove.isEnPassant)) {
      var p = playedMove.captured || (opp + 'P');
      plies.push({
        val: p[1] !== 'K' ? (PIECE_VALUES[p[1].toLowerCase()] || 0) : 0,
        byMover: true,
        isCap: true
      });
    } else {
      plies.push({ val: 0, byMover: true, isCap: false });
    }

    var cur = cloneState(afterState);
    var pv = (replyPvUciList || []).slice(0, 8);
    for (var i = 0; i < pv.length; i++) {
      var mv = uciToMove(cur, pv[i]);
      if (!mv) break;
      var isCap = Boolean(mv.captured || mv.isEnPassant);
      var val = 0;
      if (isCap) {
        var capPiece = mv.captured || ((cur.turn === 'w' ? 'b' : 'w') + 'P');
        if (capPiece[1] !== 'K') val = PIECE_VALUES[capPiece[1].toLowerCase()] || 0;
      }
      plies.push({ val: val, byMover: cur.turn === mover, isCap: isCap });
      cur = applyMoveToState(cur, mv);
    }

    // 變化若停在吃子的中途，把結尾還沒結算完的吃子拿掉
    var end = plies.length;
    while (end > 1 && plies[end - 1].isCap) end--;

    var capturedBySide = 0;
    var lostBySide = 0;
    for (var j = 0; j < end; j++) {
      if (plies[j].byMover) capturedBySide += plies[j].val;
      else lostBySide += plies[j].val;
    }

    return {
      netLoss: Math.max(0, lostBySide - capturedBySide),
      lostBySide: lostBySide,
      capturedBySide: capturedBySide
    };
  };
})();

// ---- 多核心 Stockfish（r15）----
// 放在 index.html 同一層，並在 </body> 前載入。
// 優先載入本站的 stockfish-19-lite.js（多核心）；若頁面沒有跨來源隔離、
// 檔案不存在或啟動失敗，就自動退回原本 CDN 的單核心版本。
// r15：多核心因記憶體不足啟動失敗時，等 1.5 秒重試一次再退回單核心。
// r14：同一時間最多只讓 1 個（手機）/ 2 個（電腦）多核心引擎存活，
// 其餘額外引擎一律用單核心，避免多核心共享記憶體疊加造成 Out of memory。
(function () {
  var VERSION = 'r15';

  if (typeof Stockfish19LiteClient === 'undefined') {
    console.warn('[sf-multi ' + VERSION + '] 找不到 Stockfish19LiteClient，外掛未啟用');
    return;
  }

  var LOCAL_JS = 'stockfish-19-lite.js';
  var LOCAL_WASM = 'stockfish-19-lite.wasm';

  var isMobileUa = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
  var MAX_MULTI = isMobileUa ? 1 : 2;
  var liveMulti = new Set(); // 目前佔用中的多核心名額

  window.__sfMulti = {
    version: VERSION,
    live: function () { return liveMulti.size; },
    max: MAX_MULTI
  };
  console.info('[sf-multi ' + VERSION + '] 已載入，多核心名額上限 ' + MAX_MULTI);

  var proto = Stockfish19LiteClient.prototype;
  var origInit = proto.initEngine;

  function isolated() {
    return (
      typeof crossOriginIsolated !== 'undefined' &&
      crossOriginIsolated === true &&
      typeof SharedArrayBuffer !== 'undefined'
    );
  }

  async function tryLocalMulti(self) {
    // 先佔名額（避免兩個引擎同時啟動時都搶到）
    var token = {};
    liveMulti.add(token);

    try {
      var jsUrl = new URL(LOCAL_JS, location.href).href;
      var wasmUrl = new URL(LOCAL_WASM, location.href).href;

      var urls = [jsUrl, wasmUrl];
      for (var i = 0; i < urls.length; i++) {
        var resp = await fetch(urls[i], { method: 'HEAD' });
        if (!resp.ok) {
          throw new Error('找不到 ' + urls[i] + '（HTTP ' + resp.status + '）');
        }
      }

      var threads = 1;
      var worker = await self.bootWorker(jsUrl, function (w) {
        var hashMb = isMobileUa ? 16 : 64;
        var hw =
          typeof navigator.hardwareConcurrency === 'number' && navigator.hardwareConcurrency > 0
            ? navigator.hardwareConcurrency
            : 2;
        threads = Math.max(1, Math.min(4, hw - 1));
        w.postMessage('setoption name Hash value ' + hashMb);
        w.postMessage('setoption name Threads value ' + threads);
      });

      // 引擎被 terminate 時，把名額還回去
      var origTerminate = worker.terminate.bind(worker);
      worker.terminate = function () {
        liveMulti.delete(token);
        return origTerminate();
      };

      self.worker = worker;
      self.scriptUrl = null;
      self.sourceInfo = {
        baseUrl: './',
        label: '本次使用的引擎：Stockfish 19 Lite 多核心（本站，' + threads + ' 執行緒）'
      };
      return self.sourceInfo;
    } catch (err) {
      liveMulti.delete(token);
      throw err;
    }
  }

  async function doInit(self) {
    var note = '';

    if (!isolated()) {
      note = '（單核心：頁面尚未啟用跨來源隔離）';
    } else if (liveMulti.size >= MAX_MULTI) {
      note = '（額外引擎使用單核心，節省記憶體）';
    } else {
      var lastErr = null;
      for (var attempt = 1; attempt <= 2; attempt++) {
        try {
          return await tryLocalMulti(self);
        } catch (err) {
          lastErr = err;
          try { self.worker && self.worker.terminate(); } catch (_) {}
          self.worker = null;
          var msg = String((err && err.message) || err);
          // 記憶體不足常常只是 Safari 還沒回收剛關掉的 Worker，等一下再試一次
          if (attempt === 1 && /memory|RangeError/i.test(msg)) {
            console.warn('[sf-multi ' + VERSION + '] 記憶體不足，1.5 秒後重試多核心：', err);
            await new Promise(function (r) { setTimeout(r, 1500); });
            continue;
          }
          break;
        }
      }
      console.warn('[sf-multi ' + VERSION + '] 多核心啟動失敗，退回單核心：', lastErr);
      note = '（多核心失敗，已退回單核心：' + ((lastErr && lastErr.message) || lastErr) + '）';
    }

    var src = await origInit.call(self);
    self.sourceInfo = Object.assign({}, src, { label: src.label + note });
    return self.sourceInfo;
  }

  proto.initEngine = function () {
    if (this.worker) return Promise.resolve(this.sourceInfo);
    if (!this._initPromise) {
      var self = this;
      this._initPromise = doInit(self).finally(function () {
        self._initPromise = null;
      });
    }
    return this._initPromise;
  };
})();
