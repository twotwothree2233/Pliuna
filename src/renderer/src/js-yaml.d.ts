declare module 'js-yaml' {
  export const FAILSAFE_SCHEMA: unknown
  export function load(source: string, options: { schema: unknown }): unknown
}
