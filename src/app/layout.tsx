'use client'
import { Toaster } from "@/components/ui/sonner"
import { InAppNotificationToasts } from "@/components/in-app-notification-toasts"
import "./globals.css";
import 'react-photo-view/dist/react-photo-view.css';
import { Suspense, useEffect } from "react";
import { NextIntlProvider } from "@/components/providers/NextIntlProvider";
import Script from "next/script";
import { getSyncPushQueue } from "@/lib/sync/sync-push-queue";
import { ConsoleFilter } from "@/components/console-filter";
import { TooltipProvider } from "@/components/ui/tooltip";
import { DeveloperModeController } from "@/components/developer-mode-controller";
import { AppLockGate } from "@/components/app-lock-gate";
import { CustomCssController } from "@/components/custom-css-controller";
import { ensureWebPlatformInitialized } from "@/lib/web/platform-boot";

// Boot (N-5): register the web platform adapters and run the
// once-per-boot POC cleanup before any component effect can resolve
// an adapter. This module wraps every route, and module evaluation
// precedes all renders and effects. No-op during SSR and inside the
// Tauri shell; see src/lib/web/platform-boot.ts.
ensureWebPlatformInitialized()

function AppRuntime({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    if (['/editor-window', '/quick-record', '/print', '/screenshot'].some(path => window.location.pathname.startsWith(path))) return
    getSyncPushQueue()
  }, [])
  return <>{children}</>
}

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <>
      <html lang="en" suppressHydrationWarning>
        <head>
          {/* 移动端视口设置 */}
          {/* DA-12-12 (G-F2-6 W5): user zoom is allowed (WCAG 1.4.4,
              desain F11). The scale locks that used to forbid zoom
              were removed; viewport-fit=cover is kept. Unwanted
              focus zoom on iOS stays prevented by the 16px input
              rule in mobile-styles.css, not by blocking zoom. */}
          <meta
            name="viewport"
            content="width=device-width, initial-scale=1.0, viewport-fit=cover"
          />
          <meta name="mobile-web-app-capable" content="yes" />
          <meta name="apple-mobile-web-app-capable" content="yes" />
          <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
          {/* Define isSpace function globally to fix markdown-it issues with Next.js + Turbopack
          https://github.com/markdown-it/markdown-it/issues/1082#issuecomment-2749656365 */}
          <Script id="markdown-it-fix" strategy="beforeInteractive">
            {`
              if (typeof window !== 'undefined' && typeof window.isSpace === 'undefined') {
                window.isSpace = function(code) {
                  return code === 0x20 || code === 0x09 || code === 0x0A || code === 0x0B || code === 0x0C || code === 0x0D;
                };
              }
            `}
          </Script>
        </head>
        <body suppressHydrationWarning>
          <ConsoleFilter />
          <DeveloperModeController />
          <CustomCssController />
          <Suspense>
            <TooltipProvider>
              <NextIntlProvider>
                <AppLockGate>
                  <AppRuntime>{children}</AppRuntime>
                </AppLockGate>
              </NextIntlProvider>
            </TooltipProvider>
          </Suspense>
          <Toaster closeButton richColors position="top-center" />
          <InAppNotificationToasts />
        </body>
      </html>
    </>
  );
}
