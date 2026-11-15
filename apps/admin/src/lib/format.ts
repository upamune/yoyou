/** 表示の整形（件数・大きさ・時刻）。 */

const UNITS = ["B", "KB", "MB", "GB"] as const;

export const formatBytes = (bytes: number): string => {
  let value = bytes;
  let unit = 0;

  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }

  const digits = unit === 0 || value >= 10 ? 0 : 1;

  return `${value.toFixed(digits)} ${UNITS[unit]}`;
};

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const relative = new Intl.RelativeTimeFormat("ja", { numeric: "auto" });

/** 「3 分前」「2 日後」のような相対表記。1 分未満は「たった今」。 */
export const formatRelative = (iso: string, now: number): string => {
  const diff = Date.parse(iso) - now;
  const abs = Math.abs(diff);

  if (abs < MINUTE) {
    return "たった今";
  }

  if (abs < HOUR) {
    return relative.format(Math.round(diff / MINUTE), "minute");
  }

  if (abs < DAY) {
    return relative.format(Math.round(diff / HOUR), "hour");
  }

  return relative.format(Math.round(diff / DAY), "day");
};

const dateTime = new Intl.DateTimeFormat("ja", {
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  month: "2-digit",
  year: "numeric",
});

export const formatDateTime = (iso: string): string =>
  dateTime.format(new Date(iso));

/** URL から表示用に https:// を落とす。 */
export const displayUrl = (url: string): string =>
  url.replace(/^https?:\/\//u, "").replace(/\/$/u, "");
