if ('serviceWorker' in navigator && globalThis.isSecureContext) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./service-worker.js', { scope: './' }).catch((error) => {
      console.warn('[PWA] Service Worker registration failed', error);
    });
  }, { once: true });
}
