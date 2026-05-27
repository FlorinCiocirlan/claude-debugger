export type CdpError = { code: number; message: string };

export type Message = {
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: CdpError;
  sessionId?: string;
};

export function isEvent(m: Message): boolean {
  return m.id === undefined && typeof m.method === "string" && m.method.length > 0;
}

export function isResponse(m: Message): boolean {
  return typeof m.id === "number" && (m.method === undefined || m.method === "");
}

export function isRequest(m: Message): boolean {
  return typeof m.id === "number" && typeof m.method === "string" && m.method.length > 0;
}

export function parseMessage(raw: string): Message | null {
  try {
    const obj = JSON.parse(raw);
    if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return null;
    return obj as Message;
  } catch {
    return null;
  }
}
