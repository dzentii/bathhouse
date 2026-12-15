// Only keep the initial fragment until the lazy guest page takes ownership of it.
let initial: string | undefined;

export function captureGuestLink() {
  if (!/^\/guest-pass\/?$/.test(location.pathname) || !location.hash) return;
  const fragment = location.hash.slice(1);
  history.replaceState(history.state, '', location.pathname + location.search);
  initial = undefined;
  try {
    const token = decodeURIComponent(fragment);
    if (/^[A-Za-z0-9._~+\/=-]{1,128}$/.test(token)) initial = token;
  } catch {
    // A malformed fragment must not appear in an error report.
  }
}

export function takeGuestToken() {
  const token = initial;
  initial = undefined;
  return token;
}

export function guestLink(token: string) {
  return location.origin + '/guest-pass#' + encodeURIComponent(token);
}
