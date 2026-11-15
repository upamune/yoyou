/** 表示密度（comfortable / compact）。html の data-density で CSS の変数を切り替える。 */
export type Density = "comfortable" | "compact";

const STORAGE_KEY = "yoyou-admin:density";

export const readDensity = (): Density => {
  try {
    return localStorage.getItem(STORAGE_KEY) === "compact"
      ? "compact"
      : "comfortable";
  } catch {
    return "comfortable";
  }
};

export const applyDensity = (density: Density): void => {
  document.documentElement.dataset.density = density;

  try {
    localStorage.setItem(STORAGE_KEY, density);
  } catch {
    // 保存できない（プライベートブラウズなど）ときは、このタブの間だけ効かせる。
  }
};

export const toggled = (density: Density): Density =>
  density === "compact" ? "comfortable" : "compact";
