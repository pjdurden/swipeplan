// Shows notifications while the app is closed. It caches nothing.
addEventListener('install', () => skipWaiting());
addEventListener('activate', (e) => e.waitUntil(clients.claim()));

addEventListener('push', (e) => {
  let m = {};
  try { m = e.data.json(); } catch { /* still show something */ }
  e.waitUntil(registration.showNotification(m.title || 'SwipePlan', { body: m.body || 'Something is waiting for you.',
    icon: '/icon.png', tag: 'swipeplan', renotify: true, data: { url: m.url || '/' } }));
});

addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/', location.origin).href;
  e.waitUntil((async () => {
    const [open] = await clients.matchAll({ type: 'window' });
    if (!open) return clients.openWindow(url);
    await open.focus();
    // The page moves itself: a hash change keeps it from reloading.
    open.postMessage({ open: url });
  })());
});
