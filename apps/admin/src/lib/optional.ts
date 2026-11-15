/**
 * 値があるときだけ key を持つオブジェクトを返す（exactOptionalPropertyTypes のもとで、
 * 省略できる項目を {...(x === null ? {} : { x })} と書かずに足すため）。
 */
export const maybe = <K extends string, V>(
  key: K,
  value: V | null | undefined
): Partial<Record<K, V>> => {
  const result: Partial<Record<K, V>> = {};

  if (value !== null && value !== undefined) {
    result[key] = value;
  }

  return result;
};
