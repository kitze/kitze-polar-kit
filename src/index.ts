/**
 * `@kitze/polar-kit` root barrel re-exports `@kitze/polar-kit/core` so server,
 * edge, and non-React consumers never pull React into their bundle.
 *
 * Import React UI components from `@kitze/polar-kit/react`.
 */
export * from "./core/index.js";
