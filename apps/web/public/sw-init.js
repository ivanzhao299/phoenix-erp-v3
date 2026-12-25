(function () {
  if (!('serviceWorker' in navigator)) return;
  if (location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
    navigator.serviceWorker.getRegistrations().then(function (rs) {
      rs.forEach(function (r) { if (r.active && r.active.scriptURL === location.origin + '/sw.js') r.unregister(); });
    });
    return;
  }

  // A controller change alone cannot determine whether a draft or write is in progress.
  // Finance pages decide when to reload after checking their revision and editing state.
  window.addEventListener('load', function () {
    navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' }).then(function (reg) {
      var check = function () { try { reg.update().catch(function () {}); } catch (e) { /* ignore */ } };
      check();                                   // 进页面即检查新版本
      setInterval(check, 60 * 1000);             // 之后每分钟检查
      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'visible') check();  // 回到前台再查（PWA 常驻场景关键）
      });
    }).catch(function (err) {
      console.warn('[Phoenix SW] register failed:', err);
    });
  });
})();
