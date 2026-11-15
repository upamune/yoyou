/** macOS（⌘）かどうか。ショートカットの表記と mod キーの判定に使う。 */
export const isMac = (): boolean =>
  typeof navigator !== "undefined" &&
  /mac|iphone|ipad/iu.test(navigator.platform || navigator.userAgent);
