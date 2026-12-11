import { notFound } from "next/navigation";

import { SaleView } from "@/components/sale-view";

export const metadata = { title: "Sale — Backed" };

export default async function SalePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[0-9a-f]{64}$/.test(id)) notFound();
  return (
    <main>
      <SaleView id={id} />
    </main>
  );
}
