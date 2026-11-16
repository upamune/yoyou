import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";

import { Button } from "./button.tsx";
import { Dialog, DialogContent } from "./dialog.tsx";

const Demo = () => {
  const [open, setOpen] = useState(false);

  return (
    <>
      <Button onClick={() => setOpen(true)} variant="primary">
        ダイアログを開く
      </Button>
      <Dialog onOpenChange={(next) => setOpen(next)} open={open}>
        <DialogContent
          description="この操作は取り消せません。"
          title="サイトを削除しますか？"
        >
          <p className="text-fg-muted text-sm">
            サイトのファイルとデータはすべて削除されます。
          </p>
          <div className="flex justify-end gap-2">
            <Button onClick={() => setOpen(false)}>キャンセル</Button>
            <Button onClick={() => setOpen(false)} variant="danger">
              削除する
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
};

const meta = {
  title: "UI/Dialog",
} satisfies Meta;

export default meta;

type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: () => <Demo />,
};
