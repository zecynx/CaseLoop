// Domain actions register themselves here as they land (token.* in Task 7,
// member.* in Task 8). The command layer itself stays domain-agnostic.
import {
  createTokenAction,
  listTokensAction,
  revokeTokenAction,
} from "./token";
import { registerAction } from "./registry";

registerAction(createTokenAction);
registerAction(listTokensAction);
registerAction(revokeTokenAction);

export * from "./types";
export * from "./registry";
export * from "./dispatch";
