import { useEffect, useState } from "react";

/** 相対時刻のための「いま」。1 分ごとに進める（表の列を毎回作り直さない）。 */
export const useNow = (): number => {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60 * 1000);

    return () => clearInterval(timer);
  }, []);

  return now;
};
