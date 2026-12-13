import type { ReactNode } from "react";
import { CreatorShell } from "./creator-shell";

/** Compatibility entry for the five-step pages; the frame is shared by the whole product. */
export function BeginnerShell({ children, active, workspaceNavigation, headerContent, navigationMode, topNavigation }: {
  children: ReactNode;
  active?: string;
  workspaceNavigation?: ReactNode;
  headerContent?: ReactNode;
  navigationMode?: "sidebar" | "top";
  topNavigation?: ReactNode;
}) {
  return <CreatorShell activePath={active} workspaceNavigation={workspaceNavigation} headerContent={headerContent} navigationMode={navigationMode} topNavigation={topNavigation}>{children}</CreatorShell>;
}
