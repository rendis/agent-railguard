/** Markdown files and Go helpers imported as text; esbuild and vitest load them with a text loader. */
declare module "*.md" {
  const text: string;
  export default text;
}

declare module "*.go" {
  const text: string;
  export default text;
}
