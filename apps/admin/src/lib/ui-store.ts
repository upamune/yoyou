/**
 * 画面をまたぐ UI の状態（共有パネル・コマンドパレット・ショートカット一覧・密度）。
 * どこからでも開けるように（⌘K・ショートカット・一覧の行）、1 つの小さなストアに置く。
 */
import { useSyncExternalStore } from "react";

import { applyDensity, readDensity, toggled } from "./density.ts";
import type { Density } from "./density.ts";

export interface ShareTarget {
  readonly site: string;
  /** パス単位の共有ならパス、サイト全体なら null。 */
  readonly path: string | null;
}

interface UiState {
  readonly share: ShareTarget | null;
  readonly palette: boolean;
  readonly help: boolean;
  readonly density: Density;
}

let state: UiState = {
  density: "comfortable",
  help: false,
  palette: false,
  share: null,
};

const listeners = new Set<() => void>();

const set = (patch: Partial<UiState>) => {
  state = { ...state, ...patch };

  for (const listener of listeners) {
    listener();
  }
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
};

export const useUi = <T>(select: (current: UiState) => T): T =>
  useSyncExternalStore(
    subscribe,
    () => select(state),
    () => select(state)
  );

export const ui = {
  closeShare: () => set({ share: null }),
  initDensity: () => {
    const density = readDensity();

    applyDensity(density);
    set({ density });
  },
  openShare: (target: ShareTarget) => set({ palette: false, share: target }),
  setHelp: (help: boolean) => set({ help, palette: false }),
  setPalette: (palette: boolean) => set({ palette }),
  togglePalette: () => set({ palette: !state.palette }),
  toggleDensity: () => {
    const density = toggled(state.density);

    applyDensity(density);
    set({ density });
  },
};
