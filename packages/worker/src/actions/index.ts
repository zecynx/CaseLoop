// A1 compatibility facade; remove in A2.
//
// Importing the core action catalog registers every action exactly once, then
// the worker re-exports the shared types/registry plus its legacy dispatcher.
import "@caseloop/core/actions/index";

export * from "@caseloop/core/actions/types";
export * from "@caseloop/core/actions/registry";
export * from "./dispatch";
