import type { Meta, StoryObj } from "@storybook/react-vite";

import { QrCode } from "./qr-code.tsx";

const meta = {
  component: QrCode,
  title: "Components/QrCode",
} satisfies Meta<typeof QrCode>;

export default meta;

type Story = StoryObj<typeof meta>;

export const InviteLink: Story = {
  args: { value: "https://example.yoyou.win/_yoyou/join/example-token" },
};
