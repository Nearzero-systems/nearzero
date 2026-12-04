/** Shell scripts imported as text (`with { type: "text" }`), which the compiled runner carries. */
declare module "*.sh" {
  const text: string;
  export default text;
}
