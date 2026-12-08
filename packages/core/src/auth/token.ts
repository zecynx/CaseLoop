import {
  generateToken as sharedGenerateToken,
  hashToken,
} from "../security/tokens";

export const API_TOKEN_PREFIX = "cl_";

/** 32 random bytes as 64 lowercase hex characters. */
export const generateToken = sharedGenerateToken;

/** SHA-256 hex digest used as the stored API-token lookup key. */
export const hashApiToken = hashToken;
