import { createServer, type Server } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import type { Message } from "../../src/proxy/message.js";

export type MockHandler = (conn: WebSocket, msg: Message) => void;

export type MockChrome = {
  wsUrl: string;
  httpBase: string;
  port: number;
  /** Pushes an unsolicited event to every connected ws client. */
  emit(event: Message): void;
  close(): Promise<void>;
};

export async function startMockChrome(handler: MockHandler): Promise<MockChrome> {
  const http: Server = createServer((req, res) => {
    if (req.url === "/json" || req.url === "/json/list") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify([{
        type: "page",
        title: "mock",
        url: "http://mock.local/",
        webSocketDebuggerUrl: `ws://localhost:${(http.address() as any).port}/devtools/page/mock`,
      }]));
      return;
    }
    if (req.url === "/json/version") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ Browser: "MockChrome/1.0", "webSocket-Debugger-Url": "" }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const wss = new WebSocketServer({ server: http, path: "/devtools/page/mock" });
  const conns = new Set<WebSocket>();
  wss.on("connection", (conn) => {
    conns.add(conn);
    conn.on("close", () => conns.delete(conn));
    conn.on("message", (data) => {
      let msg: Message;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      handler(conn, msg);
    });
  });

  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const port = (http.address() as any).port as number;

  return {
    wsUrl: `ws://localhost:${port}/devtools/page/mock`,
    httpBase: `http://localhost:${port}`,
    port,
    emit(event) {
      for (const c of conns) c.send(JSON.stringify(event));
    },
    close() {
      return new Promise<void>((resolve) => {
        for (const c of conns) c.terminate();
        wss.close();
        http.close(() => resolve());
      });
    },
  };
}
