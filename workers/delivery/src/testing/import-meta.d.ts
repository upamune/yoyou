// vitest（Vite）が提供する import.meta.glob の最小限の型。テスト補助でのみ使う。
interface ImportMeta {
  glob: <T>(
    pattern: string,
    options: { eager: true; import: "default"; query: "?raw" }
  ) => Record<string, T>;
}
