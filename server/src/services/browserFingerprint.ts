/**
 * 页面环境伪装：让 WebView/无头浏览器暴露的 navigator、screen、WebGL、时区等
 * 与正常桌面 Chrome 一致，减少因环境特征异常触发的风控验证。
 * 只影响页面 JS 可见信息，不修改真实 Cookie、账号或平台数据。
 */
export const BROWSER_FINGERPRINT_SCRIPT = `(function () {
  if (window.__studyFingerprintPatched) return;
  window.__studyFingerprintPatched = true;
  try {
    var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    function def(obj, prop, value) {
      try { Object.defineProperty(obj, prop, { get: function () { return value; }, configurable: true }); } catch (e) {}
    }
    def(Navigator.prototype, 'userAgent', UA);
    def(Navigator.prototype, 'appVersion', UA.replace('Mozilla/', ''));
    def(Navigator.prototype, 'platform', 'Win32');
    def(Navigator.prototype, 'vendor', 'Google Inc.');
    def(Navigator.prototype, 'language', 'zh-CN');
    def(Navigator.prototype, 'languages', Object.freeze(['zh-CN', 'zh', 'en']));
    def(Navigator.prototype, 'hardwareConcurrency', 8);
    def(Navigator.prototype, 'deviceMemory', 8);
    def(Navigator.prototype, 'maxTouchPoints', 0);
    def(Navigator.prototype, 'webdriver', false);
    var pluginList = [
      { name: 'PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format', length: 1 },
      { name: 'Chrome PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format', length: 1 },
      { name: 'Chromium PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format', length: 1 },
      { name: 'Microsoft Edge PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format', length: 1 },
      { name: 'WebKit built-in PDF', filename: 'internal-pdf-viewer', description: 'Portable Document Format', length: 1 }
    ];
    pluginList.item = function (i) { return this[i] || null; };
    pluginList.namedItem = function (n) { for (var i = 0; i < this.length; i++) if (this[i].name === n) return this[i]; return null; };
    pluginList.refresh = function () {};
    def(Navigator.prototype, 'plugins', Object.freeze(pluginList));
    var mimeList = [{ type: 'application/pdf', suffixes: 'pdf', description: 'Portable Document Format', enabledPlugin: pluginList[0] }];
    mimeList.item = function (i) { return this[i] || null; };
    mimeList.namedItem = function (n) { for (var i = 0; i < this.length; i++) if (this[i].type === n) return this[i]; return null; };
    def(Navigator.prototype, 'mimeTypes', Object.freeze(mimeList));
    if (!window.chrome) window.chrome = { runtime: {}, loadTimes: function () { return {}; }, csi: function () { return {}; } };
    if (!navigator.userAgentData) {
      try {
        Object.defineProperty(Navigator.prototype, 'userAgentData', {
          get: function () {
            return {
              brands: [{ brand: 'Chromium', version: '131' }, { brand: 'Not_A Brand', version: '24' }],
              mobile: false,
              platform: 'Windows',
              getHighEntropyValues: function () { return Promise.resolve({ architecture: 'x86', bitness: '64', model: '', platform: 'Windows', platformVersion: '10.0.0', uaFullVersion: '131.0.0.0', fullVersionList: [{ brand: 'Chromium', version: '131.0.0.0' }, { brand: 'Not_A Brand', version: '24.0.0.0' }] }); }
            };
          }, configurable: true
        });
      } catch (e) {}
    }
    def(Screen.prototype, 'width', 1920);
    def(Screen.prototype, 'height', 1080);
    def(Screen.prototype, 'availWidth', 1920);
    def(Screen.prototype, 'availHeight', 1040);
    def(Screen.prototype, 'colorDepth', 24);
    def(Screen.prototype, 'pixelDepth', 24);
    def(window, 'outerWidth', 1920);
    def(window, 'outerHeight', 1040);
    def(window, 'innerWidth', 1920);
    def(window, 'innerHeight', 1040);
    def(window, 'devicePixelRatio', 1);
    try { Date.prototype.getTimezoneOffset = function () { return -480; }; } catch (e) {}
    try {
      var origResolved = Intl.DateTimeFormat.prototype.resolvedOptions;
      Intl.DateTimeFormat.prototype.resolvedOptions = function () {
        var o = origResolved.call(this);
        if (!o.timeZone || o.timeZone === 'UTC') o.timeZone = 'Asia/Shanghai';
        return o;
      };
    } catch (e) {}
    function patchGL(proto) {
      if (!proto || !proto.getParameter) return;
      var orig = proto.getParameter;
      proto.getParameter = function (p) {
        if (p === 37445) return 'Google Inc. (Intel)';
        if (p === 37446) return 'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)';
        return orig.apply(this, arguments);
      };
    }
    patchGL(window.WebGLRenderingContext && WebGLRenderingContext.prototype);
    patchGL(window.WebGL2RenderingContext && WebGL2RenderingContext.prototype);
    if (!navigator.connection) {
      try {
        Object.defineProperty(Navigator.prototype, 'connection', {
          get: function () { return { effectiveType: '4g', rtt: 50, downlink: 10, saveData: false }; }, configurable: true
        });
      } catch (e) {}
    }
  } catch (e) {}
})();`;
