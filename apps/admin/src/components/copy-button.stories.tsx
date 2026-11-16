import type { Meta, StoryObj } from "@storybook/react-vite";

import { CopyButton } from "./copy-button.tsx";

const meta = {
  component: CopyButton,
  title: "Components/CopyButton",
} satisfies Meta<typeof CopyButton>;

export default meta;

type Story = StoryObj<typeof meta>;

export const WithLabel: Story = {
  args: { text: "https://example.yoyou.win" },
};

export const IconOnly: Story = {
  args: {
    label: "URL をコピー",
    showLabel: false,
    size: "icon",
    text: "https://example.yoyou.win",
    variant: "ghost",
  },
};
