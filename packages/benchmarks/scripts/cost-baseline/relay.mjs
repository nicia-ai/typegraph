/**
 * A TCP relay between a client and PostgreSQL that counts what passes and can
 * hold each direction back, to stand in for a network. Runs in a process of
 * its own so that its work is not charged to the client under measurement.
 *
 * An exchange is one turn of the conversation: the client speaks after the
 * server did. Everything it sends before the next answer is the same exchange.
 */
import { fork } from "node:child_process";
import net from "node:net";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

export async function startRelay(databaseUrl, oneWayMilliseconds) {
  const target = new URL(databaseUrl);
  const child = fork(
    fileURLToPath(import.meta.url),
    [target.hostname, target.port || "5432", String(oneWayMilliseconds)],
    { execArgv: [] },
  );
  const ask = (question) =>
    new Promise((resolve) => {
      child.once("message", resolve);
      if (question !== undefined) child.send(question);
    });
  const port = await ask();
  const url = new URL(databaseUrl);
  url.hostname = "127.0.0.1";
  url.port = String(port);
  return {
    url: url.href,
    /** Totals since the previous call. */
    counts: () => ask("counts"),
    stop: () => child.kill(),
  };
}

function forward(destination, oneWayMilliseconds) {
  if (oneWayMilliseconds === 0) return (chunk) => destination.write(chunk);
  const held = [];
  let polling = false;
  // Timers have millisecond resolution; polling keeps sub-millisecond delays.
  const poll = () => {
    while (held.length > 0 && held[0].due <= performance.now())
      destination.write(held.shift().chunk);
    if (held.length > 0) setImmediate(poll);
    else polling = false;
  };
  return (chunk) => {
    held.push({ chunk, due: performance.now() + oneWayMilliseconds });
    if (polling) return;
    polling = true;
    setImmediate(poll);
  };
}

if (
  process.send !== undefined &&
  process.argv[1] === fileURLToPath(import.meta.url)
) {
  const [host, port, delay] = process.argv.slice(2);
  const empty = () => ({ exchanges: 0, sent: 0, received: 0 });
  let counts = empty();
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(port), host);
    client.setNoDelay(true);
    upstream.setNoDelay(true);
    let serverSpokeLast = true;
    const toServer = forward(upstream, Number(delay));
    const toClient = forward(client, Number(delay));
    client.on("data", (chunk) => {
      if (serverSpokeLast) counts.exchanges += 1;
      serverSpokeLast = false;
      counts.sent += chunk.length;
      toServer(chunk);
    });
    upstream.on("data", (chunk) => {
      serverSpokeLast = true;
      counts.received += chunk.length;
      toClient(chunk);
    });
    for (const [socket, other] of [
      [client, upstream],
      [upstream, client],
    ]) {
      socket.on("close", () => other.destroy());
      socket.on("error", () => other.destroy());
    }
  });
  server.listen(0, "127.0.0.1", () => process.send(server.address().port));
  process.on("message", () => {
    process.send(counts);
    counts = empty();
  });
}
