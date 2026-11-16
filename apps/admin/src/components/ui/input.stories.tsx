import type { Meta, StoryObj } from "@storybook/react-vite";

import { Input } from "./input.tsx";

const meta = {
  component: Input,
  decorators: [
    (Story) => (
      <div className="w-72">
        <Story />
      </div>
    ),
  ],
  title: "UI/Input",
} satisfies Meta<typeof Input>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: { placeholder: "サイト名を入力" },
};

export const Filled: Story = {
  args: { defaultValue: "my-site" },
};

export const Invalid: Story = {
  args: { "aria-invalid": true, defaultValue: "bad name!" },
};

export const Disabled: Story = {
  args: { defaultValue: "my-site", disabled: true },
};
