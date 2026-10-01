import jwt from "jsonwebtoken";
import { env } from "./env";

export interface AccessPayload {
  sub: string; // userId
  role: string;
  type: "access";
  sid?: string;
}
export interface RefreshPayload {
  sub: string;
  type: "refresh";
  jti: string; // matches a RefreshToken row; rotation deletes it on use
  sid?: string;
}

export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export const signAccessToken = (userId: string, role: string, sid?: string) =>
  jwt.sign({ sub: userId, role, type: "access", sid } as object, env.JWT_SECRET, {
    expiresIn: "15m",
  });

export const signRefreshToken = (userId: string, jti: string, sid?: string) =>
  jwt.sign({ sub: userId, type: "refresh", sid } as object, env.JWT_REFRESH_SECRET, {
    expiresIn: "30d",
    jwtid: jti,
  });

export const verifyAccessToken = (token: string): AccessPayload => {
  // pin the algorithm — never trust the token header's alg claim
  const payload = jwt.verify(token, env.JWT_SECRET, { algorithms: ["HS256"] }) as AccessPayload;
  if (payload.type !== "access") throw new Error("wrong token type");
  return payload;
};

export const verifyRefreshToken = (token: string): RefreshPayload => {
  const payload = jwt.verify(token, env.JWT_REFRESH_SECRET, { algorithms: ["HS256"] }) as RefreshPayload;
  if (payload.type !== "refresh") throw new Error("wrong token type");
  if (!payload.jti) throw new Error("missing jti"); // pre-rotation legacy token
  return payload;
};
