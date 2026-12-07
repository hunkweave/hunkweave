import { App } from "./App";
import { createHunkweaveApi, reviewIdFromPath } from "./lib/api";
import { StartScreen } from "./components/start/StartScreen";

export function Root({ pathname = window.location.pathname }: { pathname?: string }) {
  const reviewId = reviewIdFromPath(pathname);
  return reviewId ? <App api={createHunkweaveApi(reviewId)} /> : <StartScreen />;
}
