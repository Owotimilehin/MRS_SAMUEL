import { useState } from "react";
import { Shell } from "../../components/Shell.js";
import { StatHero } from "../../components/StatHero.js";
import { PreorderRequestsBoard } from "../../components/PreorderRequestsBoard.js";

/** Owner screen: customers' pre-order requests from the website (track D). */
export function PreorderRequestsPage(): JSX.Element {
  const [waiting, setWaiting] = useState<number | null>(null);
  return (
    <Shell title="Pre-order requests" crumb="Owner">
      <StatHero
        eyebrow="Sales"
        title="Pre-order requests"
        sub="Customers asking for juice we may not have. Nothing is charged until you accept; they then have up to 48 hours to pay, and paid ones go to Preorders."
        loading={waiting === null}
        chips={[{ label: "Waiting for a reply", value: waiting ?? 0, tone: (waiting ?? 0) > 0 ? "danger" : "good" }]}
      />
      <PreorderRequestsBoard onCount={setWaiting} />
    </Shell>
  );
}
