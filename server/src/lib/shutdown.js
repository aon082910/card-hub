// `docker stop` sends SIGTERM. Node as process 1 ignores it without a handler, so Docker waited and then killed
// the server. Now: take no new requests, let the running ones finish (GRACE_MS at most), close the database, end.
const { db } = require('../db');

const GRACE_MS = 4000;

function stopOnSignal(server) {
  let stopping = false;
  const finish = () => {
    try { db.close(); } catch (e) { console.error('Card-Hub: could not close the database:', e.message); }
    process.exit(0);
  };
  const stop = (signal) => {
    if (stopping) return;
    stopping = true;
    console.log(`Card-Hub: ${signal} received, stopping`);
    server.close(finish); // also closes idle keep-alive connections
    setTimeout(() => server.closeAllConnections(), GRACE_MS);
    setTimeout(finish, GRACE_MS + 1000);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

module.exports = { stopOnSignal };
