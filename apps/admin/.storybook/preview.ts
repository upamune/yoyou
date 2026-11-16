import type { Preview } from "@storybook/react-vite";

import "../src/styles.css";

const preview: Preview = {
  initialGlobals: {
    backgrounds: { value: "canvas" },
  },
  parameters: {
    backgrounds: {
      options: {
        canvas: { name: "Canvas", value: "oklch(0.145 0.004 275)" },
        surface: { name: "Surface", value: "oklch(0.175 0.005 275)" },
      },
    },
  },
};

export default preview;
