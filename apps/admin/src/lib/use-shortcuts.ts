/** 画面全体のキーボードショートカット（lib/shortcuts.ts の SHORTCUTS）。 */
import { useEffect, useRef } from "react";

import { isMac } from "./platform.ts";
import {
  createSequenceMatcher,
  SHORTCUTS,
  strokeFromEvent,
} from "./shortcuts.ts";
import type { ShortcutId } from "./shortcuts.ts";

/** 文字を打っている場所（入力欄など）では、修飾キー付き以外のショートカットを効かせない。 */
const isTyping = (target: EventTarget | null): boolean => {
  if (!(target instanceof HTMLElement)) {
    return false;
  }

  return (
    target.isContentEditable ||
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.closest("[cmdk-root]") !== null
  );
};

export const useShortcuts = (
  handlers: Partial<Record<ShortcutId, () => void>>
) => {
  const latest = useRef(handlers);

  useEffect(() => {
    latest.current = handlers;
  });

  useEffect(() => {
    const match = createSequenceMatcher(SHORTCUTS);
    const mac = isMac();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.repeat) {
        return;
      }

      const stroke = strokeFromEvent(event, mac);

      if (isTyping(event.target) && !stroke.mod) {
        return;
      }

      const id = match(stroke, event.timeStamp);
      const handler = id === null ? undefined : latest.current[id];

      if (handler !== undefined) {
        event.preventDefault();
        handler();
      }
    };

    window.addEventListener("keydown", onKeyDown);

    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
};
