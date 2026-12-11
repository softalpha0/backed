import { Suspense } from "react";

import { AppView } from "@/components/app-view";

export const metadata = { title: "Backed app" };

export default function AppPage() {
  return (
    <main>
      <Suspense>
        <AppView />
      </Suspense>
    </main>
  );
}
