import type { Meta, StoryObj } from "@storybook/react-vite";

import { PlusIcon } from "../icons.tsx";
import { Button } from "./button.tsx";

const meta = {
  component: Button,
  title: "UI/Button",
} satisfies Meta<typeof Button>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Primary: Story = {
  args: { children: "保存する", variant: "primary" },
};

export const Variants: Story = {
  render: () => (
    <div className="flex items-center gap-2">
      <Button variant="primary">プライマリ</Button>
      <Button variant="outline">アウトライン</Button>
      <Button variant="ghost">ゴースト</Button>
      <Button variant="danger">削除する</Button>
    </div>
  ),
};

export const Sizes: Story = {
  render: () => (
    <div className="flex items-center gap-2">
      <Button size="sm">小さい</Button>
      <Button size="md">標準</Button>
      <Button aria-label="追加" size="icon">
        <PlusIcon />
      </Button>
    </div>
  ),
};

export const Disabled: Story = {
  args: { children: "保存する", disabled: true, variant: "primary" },
};
