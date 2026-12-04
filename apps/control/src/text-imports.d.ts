/** Shell scripts imported as text (`with { type: "text" }`), which the bundle carries. */
declare module "*.sh" {
  const text: string;
  export default text;
}
