// Shows the charger's messages as notifications, and opens the page when one is tapped.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('push', event => {
  let message = { title: 'Car charger', body: '' };
  try { message = event.data.json(); } catch {}
  event.waitUntil(self.registration.showNotification(message.title, { body: message.body, icon: '/icon-192.png' }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(self.clients.openWindow('/'));
});
