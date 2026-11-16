import type { Meta, StoryObj } from "@storybook/react-vite";

import { Tab, TabList, TabPanel, Tabs } from "./tabs.tsx";

const meta = {
  title: "UI/Tabs",
} satisfies Meta;

export default meta;

type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: () => (
    <Tabs className="w-96" defaultValue="overview">
      <TabList>
        <Tab value="overview">Overview</Tab>
        <Tab value="revisions">Revisions</Tab>
        <Tab value="activity">Activity</Tab>
      </TabList>
      <TabPanel className="text-fg-muted pt-4 text-sm" value="overview">
        サイトの概要を表示するパネル。
      </TabPanel>
      <TabPanel className="text-fg-muted pt-4 text-sm" value="revisions">
        リビジョンの一覧を表示するパネル。
      </TabPanel>
      <TabPanel className="text-fg-muted pt-4 text-sm" value="activity">
        操作の記録を表示するパネル。
      </TabPanel>
    </Tabs>
  ),
};
