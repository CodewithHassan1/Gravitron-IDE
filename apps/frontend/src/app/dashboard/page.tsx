'use client';

import dynamic from 'next/dynamic';

const IDE = dynamic(() => import('@/components/ide/IDE').then((m) => m.IDE), { ssr: false });

export default function DashboardPage() {
  // Always render the full IDE shell; when no folder is open, EditorArea displays the IDE Home screen.
  return <IDE />;
}
