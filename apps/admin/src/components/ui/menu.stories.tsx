import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";

import type { Visibility } from "../../lib/api/schema.ts";
import {
  VISIBILITIES,
  VISIBILITY_HINT,
  VISIBILITY_LABEL,
} from "../../lib/visibility.ts";
import { VisibilityBadge, VisibilityIcon } from "../visibility.tsx";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuTrigger,
} from "./menu.tsx";

const Demo = () => {
  const [visibility, setVisibility] = useState<Visibility>("invited");

  return (
    <Menu>
      <MenuTrigger
        aria-label="公開範囲を変える"
        className="press focus-visible:ring-accent rounded outline-none focus-visible:ring-2"
      >
        <VisibilityBadge
          className="hover:border-line-strong hover:text-fg"
          visibility={visibility}
        />
      </MenuTrigger>
      <MenuContent align="start">
        <MenuLabel>公開範囲</MenuLabel>
        {VISIBILITIES.map((next) => (
          <MenuItem
            disabled={next === visibility}
            key={next}
            onClick={() => setVisibility(next)}
          >
            <VisibilityIcon visibility={next} />
            <span className="flex-1">{VISIBILITY_LABEL[next]}</span>
            <span className="text-fg-subtle text-xs">
              {VISIBILITY_HINT[next]}
            </span>
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
};

const meta = {
  title: "UI/Menu",
} satisfies Meta;

export default meta;

type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: () => <Demo />,
};
