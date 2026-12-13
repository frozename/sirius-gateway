const real = fetch;
globalThis.fetch = Object.assign((v: RequestInfo | URL, c?: RequestInit) => {
  const url = new URL(v instanceof Request ? v.url : String(v));
  if (url.hostname !== '127.0.0.1') throw Error('offline');
  return real(v, { ...c, redirect: 'error' });
}, real);
