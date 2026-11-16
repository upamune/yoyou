import type { Meta, StoryObj } from "@storybook/react-vite";

import { EmptyState } from "./empty-state.tsx";
import { FolderIcon } from "./icons.tsx";
import { Button } from "./ui/button.tsx";

const meta = {
  component: EmptyState,
  title: "Components/EmptyState",
} satisfies Meta<typeof EmptyState>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: {
    children:
      "まだサイトがありません。最初のサイトをデプロイするとここに表示されます。",
    icon: <FolderIcon />,
    title: "サイトがありません",
  },
};

export const WithAction: Story = {
  args: {
    action: <Button variant="primary">サイトを作る</Button>,
    children: "招待リンクを発行すると、ここに表示されます。",
    icon: <FolderIcon />,
    title: "招待リンクがありません",
  },
};
