import type { IncomingMessage, ServerResponse } from "node:http";

export type Auth = {
  tenantId: string;
  actor: string;
  role: "owner" | "admin" | "viewer";
  kind: "api" | "session";
  csrf?: string;
};

export type Ctx = {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: Record<string, string>;
  raw: string;
  ip: string;
  auth: Auth | null;
};

export type Handler = (ctx: Ctx) => Promise<void>;

export type AddRoute = (method: string, path: string, handler: Handler) => void;
