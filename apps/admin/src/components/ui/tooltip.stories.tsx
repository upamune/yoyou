import type { Meta, StoryObj } from "@storybook/react-vite";

import { Button } from "./button.tsx";
import { Tooltip, TooltipProvider } from "./tooltip.tsx";

const meta = {
  title: "UI/Tooltip",
} satisfies Meta;

export default meta;

type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: () => (
    <TooltipProvider>
      <Tooltip content="共有パネルを開く">
        <Button>ホバーして表示</Button>
      </Tooltip>
    </TooltipProvider>
  ),
};
