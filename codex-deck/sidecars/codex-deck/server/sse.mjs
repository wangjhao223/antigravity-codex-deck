export function createEventBus({ keepaliveMs = 20000, historyLimit = 500 } = {}) {
  const clients = new Set();
  const history = [];
  let seq = 0;

  function removeClient(client) {
    if (!clients.has(client)) return;
    clients.delete(client);
    if (client.timer) {
      clearInterval(client.timer);
      client.timer = null;
    }
    client.cleanup?.();
  }

  function writeToClient(client, chunk) {
    const { res } = client;
    if (res.destroyed || res.writableEnded) {
      removeClient(client);
      return false;
    }
    try {
      res.write(chunk);
      return true;
    } catch {
      removeClient(client);
      return false;
    }
  }

  return {
    addClient(req, res) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders?.();
      req?.socket?.setNoDelay?.(true);

      const client = { req, res, timer: null, cleanup: null };

      const onClose = () => removeClient(client);
      req?.on?.('close', onClose);
      req?.on?.('aborted', onClose);
      res?.on?.('close', onClose);
      res?.on?.('error', onClose);

      client.cleanup = () => {
        req?.off?.('close', onClose);
        req?.off?.('aborted', onClose);
        res?.off?.('close', onClose);
        res?.off?.('error', onClose);
      };

      clients.add(client);

      writeToClient(
        client,
        `event: connected\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`
      );

      if (keepaliveMs > 0) {
        client.timer = setInterval(() => {
          writeToClient(client, ': keepalive\n\n');
        }, keepaliveMs);
        client.timer.unref?.();
      }
    },

    broadcast(eventName, payload = {}) {
      seq += 1;
      history.push({ seq, event: eventName, payload });
      if (history.length > historyLimit) {
        history.splice(0, history.length - historyLimit);
      }
      if (clients.size === 0) return;
      const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
      for (const client of Array.from(clients)) {
        writeToClient(client, frame);
      }
    },

    getLatestSeq() {
      return seq;
    },

    getEventsSince(sinceSeq = 0) {
      const parsed = Number(sinceSeq);
      const cursor = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
      const oldestSeq = history.length > 0 ? history[0].seq : seq + 1;
      const reset = cursor > 0 && cursor < oldestSeq - 1;
      const events = cursor === 0
        ? []
        : history.filter((entry) => entry.seq > cursor);
      return {
        headSeq: seq,
        reset,
        events,
      };
    },

    clientCount() {
      return clients.size;
    },

    closeAll() {
      for (const client of Array.from(clients)) {
        const { res } = client;
        removeClient(client);
        try {
          if (!res.destroyed && !res.writableEnded) {
            res.end();
          }
        } catch {
          // Ignore errors when closing client streams.
        }
      }
    },
  };
}
