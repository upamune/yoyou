import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";

import { Select } from "./select.tsx";

const OPTIONS = [
  { label: "閲覧者", value: "viewer" },
  { label: "編集者", value: "editor" },
] as const;

const Demo = () => {
  const [value, setValue] = useState<string>("viewer");

  return (
    <Select
      label="ロール"
      onChange={setValue}
      options={OPTIONS.map((option) => ({ ...option }))}
      value={value}
    />
  );
};

const meta = {
  component: Demo,
  title: "UI/Select",
} satisfies Meta<typeof Demo>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: () => <Demo />,
};
