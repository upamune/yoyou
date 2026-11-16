import type { Meta, StoryObj } from "@storybook/react-vite";

import { Badge } from "./badge.tsx";

const meta = {
  args: { children: "バッジ" },
  component: Badge,
  title: "UI/Badge",
} satisfies Meta<typeof Badge>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Tones: Story = {
  render: () => (
    <div className="flex items-center gap-2">
      <Badge tone="muted">下書き</Badge>
      <Badge tone="accent">招待リンク</Badge>
      <Badge tone="ok">公開中</Badge>
      <Badge tone="warn">期限間近</Badge>
      <Badge tone="danger">削除予定</Badge>
    </div>
  ),
};
