const ID_BYTES = 16;

/** 推測できない ID（base64url、22 文字）。文書とファイルの ID に使う。 */
export const randomId = (): string =>
  btoa(
    String.fromCodePoint(...crypto.getRandomValues(new Uint8Array(ID_BYTES)))
  )
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/[=]+$/u, "");
