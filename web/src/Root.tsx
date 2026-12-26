import { Suspense, lazy, useEffect, useMemo, useState } from "react";
import { createHunkweaveApi, reviewIdFromPath } from "./lib/api";
import { getInitialIdePath, isIdeHost, subscribeIdeNavigate } from "./lib/ideBridge";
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

  useEffect(() => {
    return initThemeSync();
  }, []);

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
    return subscribeIdeNavigate((nextPath) => {
      setIdePath(nextPath);
    });
  }, [ideHost]);

  const activePathname = ideHost ? idePath : pathname;
  const reviewPath = activePathname.split("#", 2)[0];
  const reviewId = reviewIdFromPath(reviewPath);
  const initialHunkId = hunkIdFromPath(activePathname);
  const api = useMemo(() => (reviewId ? createHunkweaveApi(reviewId) : null), [reviewId]);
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
            onNavigateHome={ideHost ? () => setIdePath("/") : undefined}
            onNavigateReview={
              ideHost
                ? (id, hunkId) =>
                    setIdePath(
                      `/r/${encodeURIComponent(id)}${hunkId ? `#hunk=${encodeURIComponent(hunkId)}` : ""}`
                    )
                : undefined
            }
          />
        ) : (
          <StartScreen navigate={ideHost ? (url) => setIdePath(url) : undefined} />
        )}
      </Suspense>
    </>
  );
}
