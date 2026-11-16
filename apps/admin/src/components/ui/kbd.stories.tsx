import type { Meta, StoryObj } from "@storybook/react-vite";

import { Shortcut } from "./kbd.tsx";

const meta = {
  args: { keys: "mod+k" },
  component: Shortcut,
  title: "UI/Shortcut",
} satisfies Meta<typeof Shortcut>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Keys: Story = {
  render: () => (
    <div className="flex flex-col gap-2">
      <span className="flex items-center gap-2 text-sm">
        コマンドパレット <Shortcut keys="mod+k" />
      </span>
      <span className="flex items-center gap-2 text-sm">
        共有パネル <Shortcut keys="s" />
      </span>
      <span className="flex items-center gap-2 text-sm">
        ショートカット一覧 <Shortcut keys="?" />
      </span>
    </div>
  ),
};
