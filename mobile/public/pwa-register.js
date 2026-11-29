if (window.isSecureContext && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('/veltrix-worker.js').catch(() => {
    // The web application can continue normally when registration is unavailable.
  });
}
