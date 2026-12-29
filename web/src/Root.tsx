import { Suspense, lazy, useEffect, useMemo, useState } from "react";
import { createHunkweaveApi, reviewIdFromPath } from "./lib/api";
import { DEMO_REVIEW_ID, createDemoHunkweaveApi } from "./lib/demoReview";
import {
  getInitialIdePath,
  isIdeHost,
  notifyIdeRouteChanged,
  openIdeRoute,
  subscribeIdeNavigate,
} from "./lib/ideBridge";
import { installIdeClipboardShortcuts } from "./lib/clipboard";
import { initThemeSync } from "./lib/theme";
import { GlobalTooltip } from "./components/ui/GlobalTooltip";

const App = lazy(() => import("./App").then((m) => ({ default: m.App })));
const StartScreen = lazy(() =>
  import("./components/start/StartScreen").then((m) => ({ default: m.StartScreen }))
);

function hunkIdFromPath(path: string): string | null {
  const hash = path.split("#", 2)[1];
  if (!hash?.startsWith("hunk=")) return null;
  try {
    return decodeURIComponent(hash.slice("hunk=".length));
  } catch {
    return null;
  }
}

export function Root({ pathname = window.location.pathname }: { pathname?: string }) {
  const ideHost = isIdeHost();
  const [idePath, setIdePath] = useState<string>(() => getInitialIdePath() ?? pathname);
  const [standalonePath, setStandalonePath] = useState<string>(pathname);

  useEffect(() => {
    return initThemeSync();
  }, []);

  useEffect(() => {
    if (ideHost) return;
    const onPop = () => setStandalonePath(window.location.pathname + window.location.hash);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [ideHost]);

  const navigateStandalone = (nextUrl: string) => {
    try {
      window.history.pushState({}, "", nextUrl);
    } catch {
      // Ignore restricted history APIs in embedded frames/tests.
    }
    setStandalonePath(nextUrl);
  };

  // Single global Cmd/Ctrl listener toggles `html.hw-mod-held` instead of one per hunk card.
  useEffect(() => {
    const root = document.documentElement;
    const setHeld = (held: boolean) => {
      root.classList.toggle("hw-mod-held", held);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Control" || e.key === "Meta") setHeld(true);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Control" || e.key === "Meta") setHeld(false);
    };
    const onBlur = () => setHeld(false);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
      setHeld(false);
    };
  }, []);

  useEffect(() => {
    if (!ideHost) return;
    return installIdeClipboardShortcuts();
  }, [ideHost]);

  useEffect(() => {
    if (!ideHost) return;
    return subscribeIdeNavigate((nextPath) => {
      setIdePath(nextPath);
    });
  }, [ideHost]);

  const activePathname = ideHost ? idePath : standalonePath;
  const reviewPath = activePathname.split("#", 2)[0];
  const reviewId = reviewIdFromPath(reviewPath);
  const initialHunkId = hunkIdFromPath(activePathname);
  const isDemo = reviewId === DEMO_REVIEW_ID;
  useEffect(() => {
    if (!ideHost) return;
    notifyIdeRouteChanged(activePathname, reviewId);
  }, [ideHost, activePathname, reviewId]);
  const api = useMemo(
    () =>
      !reviewId ? null : isDemo ? createDemoHunkweaveApi() : createHunkweaveApi(reviewId),
    [reviewId, isDemo]
  );
  return (
    <>
      <GlobalTooltip />
      <Suspense
        fallback={
          <div className="flex h-screen items-center justify-center bg-[var(--hw-canvas)] text-xs text-[var(--hw-muted)]">
            Loading Hunkweave…
          </div>
        }
      >
        {reviewId && api ? (
          <App
            key={reviewId}
            api={api}
            initialHunkId={initialHunkId}
            onNavigateHome={
              ideHost
                ? () => {
                    if (!openIdeRoute("/")) setIdePath("/");
                  }
                : isDemo
                ? () => navigateStandalone("/")
                : undefined
            }
            onNavigateReview={
              ideHost
                ? (id, hunkId) => {
                    const nextUrl = `/r/${encodeURIComponent(id)}${hunkId ? `#hunk=${encodeURIComponent(hunkId)}` : ""}`;
                    if (!openIdeRoute(nextUrl)) setIdePath(nextUrl);
                  }
                : undefined
            }
          />
        ) : (
          <StartScreen
            navigate={
              ideHost
                ? (url) => {
                    if (!openIdeRoute(url)) setIdePath(url);
                  }
                : (url) => {
                    if (url === `/r/${DEMO_REVIEW_ID}`) {
                      navigateStandalone(url);
                    } else {
                      window.location.assign(url);
                    }
                  }
            }
          />
        )}
      </Suspense>
    </>
  );
}
