/** 各 API で共有する小さな道具。 */
import { YoyouError } from "./errors.ts";

/** パスの 1 区間にする（区切り文字などが紛れ込んでも別の経路にならないように）。 */
export const segment = (value: string): string => encodeURIComponent(value);

/** コレクション名・ルーム名の形（API と同じ）。 */
const NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;

/** 呼び出しの形が API の規則に合わないことを、送る前に知らせる（API と同じ 400）。 */
export const badRequest = (message: string): YoyouError =>
  new YoyouError({ code: "BadRequest", message, status: 400 });

/** 名前の形が API の規則に合わなければ、呼んだその場で YoyouError（400）を投げる。 */
export const assertName = (name: string, label: string): void => {
  if (!NAME_PATTERN.test(name)) {
    throw badRequest(`${label}は英数字・_・- で 64 文字まで`);
  }
};

/** 404 を null にする（取得系の「無ければ null」）。それ以外の失敗はそのまま投げる。 */
export const orNull = async <T>(promise: Promise<T>): Promise<T | null> => {
  try {
    return await promise;
  } catch (error) {
    if (error instanceof YoyouError && error.status === 404) {
      return null;
    }

    throw error;
  }
};
