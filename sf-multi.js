// sf-multi.js
// 多核心 Stockfish 外掛：放在 index.html 同一層，並在 </body> 前載入。
// 優先載入本站的 stockfish-19-lite.js（多核心）；若頁面沒有跨來源隔離、
// 檔案不存在或啟動失敗，就自動退回原本 CDN 的單核心版本。
(function () {
  if (typeof Stockfish19LiteClient === 'undefined') {
    console.warn('[sf-multi] 找不到 Stockfish19LiteClient，外掛未啟用');
    return;
  }

  var LOCAL_JS = 'stockfish-19-lite.js';
  var LOCAL_WASM = 'stockfish-19-lite.wasm';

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
      var isMobileUa = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
      var hashMb = isMobileUa ? 64 : 128;
      var hw =
        typeof navigator.hardwareConcurrency === 'number' && navigator.hardwareConcurrency > 0
          ? navigator.hardwareConcurrency
          : 2;
      threads = Math.max(1, Math.min(4, hw - 1));
      w.postMessage('setoption name Hash value ' + hashMb);
      w.postMessage('setoption name Threads value ' + threads);
    });

    self.worker = worker;
    self.scriptUrl = null;
    self.sourceInfo = {
      baseUrl: './',
      label: '本次使用的引擎：Stockfish 19 Lite 多核心（本站，' + threads + ' 執行緒）'
    };
    return self.sourceInfo;
  }

  async function doInit(self) {
    var note = '';

    if (isolated()) {
      try {
        return await tryLocalMulti(self);
      } catch (err) {
        console.warn('[sf-multi] 多核心啟動失敗，退回單核心：', err);
        note = '（多核心失敗，已退回單核心：' + ((err && err.message) || err) + '）';
        try { self.worker && self.worker.terminate(); } catch (_) {}
        self.worker = null;
      }
    } else {
      note = '（單核心：頁面尚未啟用跨來源隔離）';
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
