import type { Meta, StoryObj } from "@storybook/react-vite";

import { Skeleton } from "./skeleton.tsx";

const meta = {
  component: Skeleton,
  title: "UI/Skeleton",
} satisfies Meta<typeof Skeleton>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Rows: Story = {
  render: () => (
    <div className="flex w-80 flex-col gap-2">
      <Skeleton className="h-4 w-2/3" />
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-1/2" />
    </div>
  ),
};
