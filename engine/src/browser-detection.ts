/**
 * Browser detection utilities for platform-specific optimizations and warnings
 */

/**
 * Detects if the user is on iOS Safari (not Chrome on iOS)
 * Safari on iOS has performance limitations with WebGL in Workers
 */
export function isIOSSafari(): boolean {
  if (typeof window === 'undefined') return false;

  const ua = navigator.userAgent.toLowerCase();

  // Check if iOS device
  const isIOS = /iphone|ipad|ipod/.test(ua);
  if (!isIOS) return false;

  // Check if Safari (not Chrome, not Firefox, not other browsers)
  // Safari contains "safari" but Chrome also contains "safari" + "crios"
  // Firefox contains "fxios"
  const isSafari = /safari/.test(ua) && !/chrome/.test(ua) && !/crios/.test(ua) && !/fxios/.test(ua);

  return isSafari;
}

/**
 * Detects if the user is on Chrome for iOS
 */
export function isIOSChrome(): boolean {
  if (typeof window === 'undefined') return false;

  const ua = navigator.userAgent.toLowerCase();

  // Check if iOS device
  const isIOS = /iphone|ipad|ipod/.test(ua);
  if (!isIOS) return false;

  // Chrome on iOS uses "crios" in user agent
  return /crios/.test(ua);
}

/**
 * Detects if the user is on any iOS device
 */
export function isIOS(): boolean {
  if (typeof window === 'undefined') return false;

  const ua = navigator.userAgent.toLowerCase();
  return /iphone|ipad|ipod/.test(ua);
}

/**
 * Detects if the user is on desktop Safari
 */
export function isDesktopSafari(): boolean {
  if (typeof window === 'undefined') return false;

  const ua = navigator.userAgent.toLowerCase();

  // Check if Safari (not Chrome)
  const isSafari = /safari/.test(ua) && !/chrome/.test(ua);

  // Check if not iOS
  const isNotIOS = !/iphone|ipad|ipod/.test(ua);

  return isSafari && isNotIOS;
}
