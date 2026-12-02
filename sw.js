const CACHE = 'suishenting-v6';
const SHELL = ['./', 'index.html', 'app.css', 'app.js', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png', 'icons/icon-maskable-512.png'];

// 安装：用最简单的写法缓存程序文件（兼容 iOS 12）
self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(SHELL); }).then(function () { return self.skipWaiting(); }));
});
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

function isShell(url) {
  return /\/(index\.html|app\.js|app\.css|manifest\.webmanifest)?$/.test(url.pathname);
}

// 页面和程序文件：联网时先取最新版（最多等 4 秒），没网时用缓存；图标等其他文件：先用缓存
self.addEventListener('fetch', function (e) {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (req.mode === 'navigate' || isShell(url)) {
    e.respondWith(caches.open(CACHE).then(function (cache) {
      const net = fetch(req).then(function (res) {
        if (res && res.ok) cache.put(req, res.clone());
        return res;
      });
      const timeout = new Promise(function (resolve) { setTimeout(resolve, 4000); });
      return Promise.race([net.catch(function () { return null; }), timeout]).then(function (res) {
        if (res) return res;
        return cache.match(req, { ignoreSearch: true }).then(function (hit) {
          return hit || net.catch(function () { return cache.match('index.html'); });
        });
      });
    }));
    return;
  }
  e.respondWith(caches.open(CACHE).then(function (cache) {
    return cache.match(req, { ignoreSearch: true }).then(function (hit) {
      return hit || fetch(req).then(function (res) { if (res && res.ok) cache.put(req, res.clone()); return res; });
    });
  }));
});
