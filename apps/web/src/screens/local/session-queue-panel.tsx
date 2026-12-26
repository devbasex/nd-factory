import type { ComponentProps } from "react";
import { type AcceptanceSource, useAcceptanceTests } from "./acceptance-lists.ts";
import { QueuePanelBody } from "./queue-panel.tsx";

// セッションの進捗のパネル。受け入れテストの一覧（#2522）は、パネルが見えている間だけ読むので、パネルの中身と一緒に持つ

export function SessionQueuePanel({ client, device, machineId, containerId, ...panel }: AcceptanceSource & Omit<ComponentProps<typeof QueuePanelBody>, "acceptance">) {
  return <QueuePanelBody {...panel} acceptance={useAcceptanceTests({ client, device, machineId, containerId }).lists} />;
}
