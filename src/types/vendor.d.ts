declare module 'markdown-it' {
  const MarkdownIt: new (options: Record<string, unknown>) => unknown;
  export default MarkdownIt;
}

declare module 'js-yaml' {
  export function loadAll(source: string): unknown[];
  export function dump(value: unknown, options?: Record<string, unknown>): string;

  const yaml: {
    loadAll: typeof loadAll;
    dump: typeof dump;
  };

  export default yaml;
}
