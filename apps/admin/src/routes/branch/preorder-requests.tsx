import { useState } from "react";
import { BranchShell } from "../../components/BranchShell.js";
import { BranchTabs } from "../../components/BranchTabs.js";
import { StatHero } from "../../components/StatHero.js";
import { PreorderRequestsBoard } from "../../components/PreorderRequestsBoard.js";
import { ORDER_TABS } from "../../components/branch-tabs.js";

/** Till staff who look after online orders see this shop's pre-order requests (track D). */
export function BranchPreorderRequestsPage({ branchId }: { branchId: string }): JSX.Element {
  const [waiting, setWaiting] = useState<number | null>(null);
  return (
    <BranchShell branchId={branchId} title="Pre-order requests">
      <StatHero
        eyebrow="Branch"
        title="Pre-order requests"
        sub="Customers asking for juice we may not have. Nothing is charged until you accept; paid ones go to Preorders."
        loading={waiting === null}
        chips={[{ label: "Waiting for a reply", value: waiting ?? 0, tone: (waiting ?? 0) > 0 ? "danger" : "good" }]}
      />
      <BranchTabs items={ORDER_TABS} />
      <PreorderRequestsBoard onCount={setWaiting} />
    </BranchShell>
  );
}
