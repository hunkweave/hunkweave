import { useEffect, useMemo, useState } from "react";
import { App } from "./App";
import { createHunkweaveApi, reviewIdFromPath } from "./lib/api";
import { getInitialIdePath, isIdeHost, subscribeIdeNavigate } from "./lib/ideBridge";
import { initThemeSync } from "./lib/theme";
import { StartScreen } from "./components/start/StartScreen";
import { GlobalTooltip } from "./components/ui/GlobalTooltip";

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
    </>
  );
}
