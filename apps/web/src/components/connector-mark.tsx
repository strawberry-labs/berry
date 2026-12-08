import { PlugZap } from "lucide-react";
import { useState } from "react";

const PRODUCT_MARKS = new Map([
  ["google-workspace", "/connectors/google/drive.svg"],
  ["gmail", "/connectors/google/gmail.svg"],
  ["google-calendar", "/connectors/google/calendar.svg"],
]);

export function mcpFaviconUrl(apiBaseUrl: string | null | undefined, id: string, updatedAt?: string | null): string | undefined {
  if (!apiBaseUrl) return undefined;
  const version = updatedAt ? "?v=" + encodeURIComponent(updatedAt) : "";
  return apiBaseUrl.replace(/\/+$/, "") + "/v1/connectors/" + encodeURIComponent(id) + "/favicon" + version;
}

export function ConnectorMark({ connectorKey, faviconUrl, className }: { connectorKey?: string; faviconUrl?: string | undefined; className?: string }) {
  const src = (connectorKey ? PRODUCT_MARKS.get(connectorKey) : undefined) ?? faviconUrl;
  const [failedSrc, setFailedSrc] = useState<string>();
  return src && src !== failedSrc
    ? <img src={src} alt="" aria-hidden className={className} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailedSrc(src)} />
    : <PlugZap aria-hidden className={className} />;
}

export function GoogleWorkspaceWordmark() {
  return <>
    <img className="h-5 w-auto dark:hidden" src="/connectors/google/workspace-wordmark.png" alt="Google Workspace" />
    <span className="hidden dark:inline">Google Workspace</span>
  </>;
}
