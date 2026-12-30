/** `import font from "….woff2" with { type: "file" }`: the address the bundler gives the file. */
declare module "*.woff2" {
  const address: string;
  export default address;
}
