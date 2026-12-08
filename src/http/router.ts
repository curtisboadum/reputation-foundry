import type { Handler } from "./types.ts";

type Route = { method: string; parts: string[]; handler: Handler };

/** Minimal exact-segment router with `:param` capture. */
export class Router {
  private readonly routes: Route[] = [];

  add(method: string, path: string, handler: Handler): void {
    this.routes.push({ method, parts: path.split("/").filter(Boolean), handler });
  }

  match(method: string, pathname: string): { handler: Handler; params: Record<string, string> } | null {
    const parts = pathname.split("/").filter(Boolean);
    for (const route of this.routes) {
      if (route.method !== method || route.parts.length !== parts.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < parts.length; i += 1) {
        const pattern = route.parts[i]!;
        if (pattern.startsWith(":")) params[pattern.slice(1)] = decodeURIComponent(parts[i]!);
        else if (pattern !== parts[i]) {
          ok = false;
          break;
        }
      }
      if (ok) return { handler: route.handler, params };
    }
    return null;
  }
}
