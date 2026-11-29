import type { Metadata, Viewport } from 'next';
import './globals.css';

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: '#0E4D38',
};

export const metadata: Metadata = {
  title: 'NESTA — Separate Money. Shared Life.',
  description:
    'Platform keuangan pasangan & keluarga untuk mengelola pengeluaran bersama, kas bersama, anggaran, tagihan, dan target tabungan tanpa menggabungkan rekening pribadi.',
  manifest: '/manifest.webmanifest',
  appleWebApp: {
    capable: true,
    statusBarStyle: 'default',
    title: 'NESTA',
  },
  icons: {
    icon: [
      { url: '/icon.svg', type: 'image/svg+xml' },
      { url: '/icon-192.png', sizes: '192x192', type: 'image/png' },
    ],
    apple: [
      { url: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' },
    ],
  },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body className="antialiased bg-[#F7F6F2] text-[#101D2B]">{children}</body>
    </html>
  );
}
