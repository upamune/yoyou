const RESERVED_SUBDOMAINS = new Set(["api", "www"]);

/**
 * Host ヘッダからサイトのサブドメインを取り出す。
 * ベースドメイン直下の単一ラベルだけをサイトとして扱い、
 * それ以外（ベースドメイン自体、深い階層、予約済み）は null を返す。
 */
export const parseSiteSubdomain = (
  host: string,
  baseDomain: string
): string | null => {
  const hostname = host.split(":")[0]?.toLowerCase() ?? "";
  const suffix = `.${baseDomain.toLowerCase()}`;

  if (!hostname.endsWith(suffix)) {
    return null;
  }

  const subdomain = hostname.slice(0, -suffix.length);

  if (subdomain.length === 0 || subdomain.includes(".")) {
    return null;
  }

  if (RESERVED_SUBDOMAINS.has(subdomain)) {
    return null;
  }

  return subdomain;
};
