/// <reference types="vite/client" />

/** `version` of package.json, set by vite.config.ts */
declare const __APP_VERSION__: string;

interface Window {
  viewerWindow?: {
    setInspectorMinimumHeight(height: number): void;
  };
}
