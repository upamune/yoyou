import type { Meta, StoryObj } from "@storybook/react-vite";

import { VisibilityBadge } from "./visibility.tsx";

const meta = {
  args: { visibility: "public" },
  component: VisibilityBadge,
  title: "Components/VisibilityBadge",
} satisfies Meta<typeof VisibilityBadge>;

export default meta;

type Story = StoryObj<typeof meta>;

export const All: Story = {
  render: () => (
    <div className="flex items-center gap-2">
      <VisibilityBadge visibility="public" />
      <VisibilityBadge visibility="invited" />
      <VisibilityBadge visibility="private" />
      <VisibilityBadge inherited visibility="public" />
    </div>
  ),
};
