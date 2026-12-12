// Preloaded into every test process by scripts/run-tests.ts (`--import`), so a
// fixture server's idle keep-alive connections never hold a finished file open.
//
// A test file that serves HTTP on loopback usually unref()s its server, but the
// connections the server accepted stay ref'd until Node's server keep-alive
// timeout (5 s) closes them. The file's tests were done; its process waited out
// the timeout anyway, which cost seconds a file across every file that starts a
// server. Each accepted HTTP socket is unref'd here instead, the moment it connects.
//
// Nothing a test waits on is lost: a request in flight holds the process open
// from the client's side, and a server that was never unref()'d still does
// until it is closed. This is not `--test-force-exit`, which ends a process
// once its first batch of tests settles and silently drops tests a file
// registers after a top-level await.
import dc from 'node:diagnostics_channel';
import { Server as HttpServer } from 'node:http';
import type { Socket } from 'node:net';

dc.subscribe('net.server.socket', (message) => {
  // Raw TCP fixtures such as the fake mixer await the last socket closing
  // during server.close(). On Node 22 an unref there can strand that await.
  const { socket } = message as { socket: Socket & { server?: unknown } };
  if (socket.server instanceof HttpServer) socket.unref();
});
