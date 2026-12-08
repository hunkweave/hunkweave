import { useEffect, useState } from "react";
import { App } from "./App";
import { createHunkweaveApi, reviewIdFromPath } from "./lib/api";
import { getInitialIdePath, isIdeHost, subscribeIdeNavigate } from "./lib/ideBridge";
import { initThemeSync } from "./lib/theme";
import { StartScreen } from "./components/start/StartScreen";
import { GlobalTooltip } from "./components/ui/GlobalTooltip";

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
  const reviewId = reviewIdFromPath(activePathname);
  return (
    <>
      <GlobalTooltip />
      {reviewId ? (
        <App
          key={reviewId}
          api={createHunkweaveApi(reviewId)}
          onNavigateHome={ideHost ? () => setIdePath("/") : undefined}
        />
      ) : (
        <StartScreen navigate={ideHost ? (url) => setIdePath(url) : undefined} />
      )}
    </>
  );
}
