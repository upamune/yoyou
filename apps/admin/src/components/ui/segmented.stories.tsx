import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";

import { Segmented } from "./segmented.tsx";

const OPTIONS = [
  { label: "公開", value: "public" },
  { label: "招待のみ", value: "invited" },
  { label: "非公開", value: "private" },
] as const;

const Demo = () => {
  const [value, setValue] = useState<string>("invited");

  return (
    <Segmented
      label="公開範囲"
      onChange={setValue}
      options={OPTIONS.map((option) => ({ ...option }))}
      value={value}
    />
  );
};

const meta = {
  component: Demo,
  title: "UI/Segmented",
} satisfies Meta<typeof Demo>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: () => <Demo />,
};
