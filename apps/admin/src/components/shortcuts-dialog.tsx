import { SHORTCUTS } from "../lib/shortcuts.ts";
import { ui, useUi } from "../lib/ui-store.ts";
import { Dialog, DialogContent } from "./ui/dialog.tsx";
import { Shortcut } from "./ui/kbd.tsx";

const GROUPS = ["全体", "移動", "サイト"] as const;

/** ? で開くショートカット一覧。 */
export const ShortcutsDialog = () => {
  const open = useUi((state) => state.help);

  return (
    <Dialog onOpenChange={(next) => ui.setHelp(next)} open={open}>
      <DialogContent
        className="instant"
        description="入力欄の外で押します。g は続けてもう 1 つ押します。"
        title="キーボードショートカット"
      >
        <div className="grid gap-4">
          {GROUPS.map((group) => (
            <section className="space-y-1" key={group}>
              <h3 className="text-fg-subtle text-xs font-medium">{group}</h3>
              <ul className="divide-line border-line divide-y rounded-lg border">
                {SHORTCUTS.filter((shortcut) => shortcut.group === group).map(
                  (shortcut) => (
                    <li
                      className="flex h-9 items-center justify-between px-3 text-sm"
                      key={shortcut.id}
                    >
                      <span className="text-fg-muted">{shortcut.label}</span>
                      <Shortcut keys={shortcut.keys} />
                    </li>
                  )
                )}
              </ul>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
};
