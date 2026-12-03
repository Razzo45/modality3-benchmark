import { notFound } from "next/navigation";
import { RUN_ID } from "@/harness/store";
import { RunView } from "./run-view";

export const dynamic = "force-dynamic";

export default async function RunPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!RUN_ID.test(id)) notFound();
  return <RunView id={id} />;
}
