/** Go helpers and the install script are loaded as text by esbuild and vitest. */
declare module "*.go" {
  const text: string;
  export default text;
}

declare module "*.sh" {
  const text: string;
  export default text;
}
