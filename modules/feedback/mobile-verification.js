(function () {
  const mobileOrigins = new Set(['https://localhost', 'capacitor://localhost']);

  function start(event) {
    if (event.source !== window.parent || !mobileOrigins.has(event.origin)) return;
    if (event.data?.type !== 'ephone-mobile-feedback' || event.ports.length !== 1) return;
    window.removeEventListener('message', start);
    const port = event.ports[0];
    const notify = (type, token) => port.postMessage({ type, token });
    try {
      window.turnstile.render('#verification', {
        sitekey: window.EPHONE_FEEDBACK_CONFIG.turnstileSiteKey,
        theme: 'light',
        size: 'flexible',
        callback: token => notify('token', token),
        'expired-callback': () => notify('expired'),
        'error-callback': () => notify('error'),
      });
      notify('ready');
    } catch (_) {
      notify('error');
    }
  }
  window.addEventListener('message', start);
})();
